require('dotenv').config();
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const nodemailer = require('nodemailer');
const path = require('path');
const qrcode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const { generateReportImage } = require('./report-generator');

// ─── WhatsApp (Baileys — no Chromium needed) ──────────────────────────────────
let waSocket = null;
let waStatus = 'disconnected'; // 'disconnected'|'connecting'|'qr_pending'|'pairing'|'connected'
let waQR = null;
let waPairingCode = null;
const WA_AUTH_DIR = path.join(__dirname, '.wa_auth');

async function connectWhatsApp(phoneNumber = null) {
  // Dynamic import (Baileys is ESM)
  const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
  } = await import('@whiskeysockets/baileys');

  const { version } = await fetchLatestBaileysVersion();
  const { state, saveCreds } = await useMultiFileAuthState(WA_AUTH_DIR);

  waSocket = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
    },
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['Spoorthy Residency', 'Chrome', '1.0.0'],
    generateHighQualityLinkPreview: false
  });

  // Request pairing code instead of QR if phone given
  if (phoneNumber && !state.creds.registered) {
    waStatus = 'connecting';
    // Wait briefly then request pairing code
    setTimeout(async () => {
      try {
        const code = await waSocket.requestPairingCode(phoneNumber.replace(/[^0-9]/g, ''));
        waPairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
        waStatus = 'pairing';
        console.log('🔑 Pairing code:', waPairingCode);
      } catch (e) {
        console.error('Pairing code error:', e.message);
        waStatus = 'qr_pending'; // fallback to QR
      }
    }, 3000);
  }

  waSocket.ev.on('connection.update', async update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !phoneNumber) {
      waStatus = 'qr_pending';
      waQR = await qrcode.toDataURL(qr);
      console.log('📱 QR ready — scan in WhatsApp');
    }

    if (connection === 'open') {
      waStatus = 'connected';
      waQR = null;
      waPairingCode = null;
      console.log('✅ WhatsApp connected!');
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.log('WhatsApp closed, code:', code, 'loggedOut:', loggedOut);
      waSocket = null;
      waStatus = 'disconnected';
      waQR = null;
      waPairingCode = null;
      if (loggedOut && fs.existsSync(WA_AUTH_DIR))
        fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
    }
  });

  waSocket.ev.on('creds.update', saveCreds);
}

async function disconnectWhatsApp() {
  if (waSocket) {
    try { await waSocket.logout(); } catch (e) {}
    try { waSocket.end(); } catch (e) {}
    waSocket = null;
  }
  waStatus = 'disconnected';
  waQR = null;
  waPairingCode = null;
  if (fs.existsSync(WA_AUTH_DIR)) fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
}

const app = express();
const db = new DatabaseSync(path.join(__dirname, 'expenses.db'));

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

db.exec(`
  CREATE TABLE IF NOT EXISTS flats (
    flat_no    TEXT    PRIMARY KEY,
    sort_order INTEGER DEFAULT 0,
    is_common  INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS water_readings (
    month              TEXT NOT NULL,
    flat_no            TEXT NOT NULL,
    final_reading      REAL DEFAULT 0,
    previous_reading   REAL DEFAULT 0,
    total_reading      REAL DEFAULT 0,
    maintenance_amount REAL DEFAULT 2300,
    PRIMARY KEY (month, flat_no)
  );
  CREATE TABLE IF NOT EXISTS tanker_info (
    month         TEXT PRIMARY KEY,
    no_of_tankers INTEGER DEFAULT 0,
    tanker_cost   REAL DEFAULT 1100,
    total_liters  REAL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS maintenance_expenses (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    month       TEXT NOT NULL,
    description TEXT NOT NULL,
    amount      REAL DEFAULT 0,
    sort_order  INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS monthly_finance (
    month              TEXT PRIMARY KEY,
    total_received     REAL DEFAULT 0,
    prev_month_balance REAL DEFAULT 0,
    pending_amount     REAL DEFAULT 0,
    pending_from       TEXT DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

if (db.prepare('SELECT COUNT(*) as c FROM flats').get().c === 0) {
  const ins = db.prepare('INSERT OR IGNORE INTO flats (flat_no, sort_order, is_common) VALUES (?,?,?)');
  [['101',1,0],['102',2,0],['201',3,0],['202',4,0],
   ['301',5,0],['302',6,0],['401',7,0],['402',8,0],
   ['501',9,0],['Common Water',10,1]
  ].forEach(r => ins.run(...r));
}

function getMonthData(month) {
  const flatRows = db.prepare('SELECT * FROM flats ORDER BY sort_order').all();

  // Compute previous month string (e.g. 2026-04 → 2026-03)
  const [yr, mo] = month.split('-').map(Number);
  const prevDate  = new Date(yr, mo - 2, 1);
  const prevMonth = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;

  const getPrevFinal = db.prepare(
    'SELECT final_reading FROM water_readings WHERE month=? AND flat_no=?'
  );

  // Insert new rows — pre-fill previous_reading from last month's final_reading
  const insertRow = db.prepare(`
    INSERT OR IGNORE INTO water_readings (month, flat_no, maintenance_amount, previous_reading)
    VALUES (?, ?, ?, ?)
  `);
  // For existing rows that haven't had data entered yet, also sync previous_reading
  const syncPrev = db.prepare(`
    UPDATE water_readings
    SET previous_reading = ?, total_reading = 0
    WHERE month = ? AND flat_no = ? AND final_reading = 0 AND previous_reading = 0
  `);

  flatRows.forEach(f => {
    const prev = getPrevFinal.get(prevMonth, f.flat_no);
    const prevFinal = prev ? (prev.final_reading || 0) : 0;
    insertRow.run(month, f.flat_no, f.is_common ? 0 : 2300, prevFinal);
    if (prevFinal > 0) syncPrev.run(prevFinal, month, f.flat_no);
  });

  const readings = db.prepare(`
    SELECT w.*, f.is_common, f.sort_order
    FROM water_readings w JOIN flats f ON f.flat_no = w.flat_no
    WHERE w.month = ? ORDER BY f.sort_order
  `).all(month);

  let tanker = db.prepare('SELECT * FROM tanker_info WHERE month=?').get(month);
  if (!tanker) {
    db.prepare('INSERT OR IGNORE INTO tanker_info (month) VALUES (?)').run(month);
    tanker = db.prepare('SELECT * FROM tanker_info WHERE month=?').get(month);
  }

  const expenses = db.prepare('SELECT * FROM maintenance_expenses WHERE month=? ORDER BY sort_order,id').all(month);

  let finance = db.prepare('SELECT * FROM monthly_finance WHERE month=?').get(month);
  if (!finance) {
    db.prepare('INSERT OR IGNORE INTO monthly_finance (month) VALUES (?)').run(month);
    finance = db.prepare('SELECT * FROM monthly_finance WHERE month=?').get(month);
  }

  const totalTankerCost = tanker.no_of_tankers * tanker.tanker_cost;
  const autoLiters = readings.filter(r => !r.is_common).reduce((s, r) => s + (r.total_reading||0), 0);
  const effectiveLiters = tanker.total_liters > 0 ? tanker.total_liters : autoLiters;
  const perLiterCost = effectiveLiters > 0 ? totalTankerCost / effectiveLiters : 0;

  const flats = readings.map(r => {
    const waterAmount = r.is_common ? 0 : Math.round(r.total_reading * perLiterCost);
    const totalAmount = r.is_common ? 0 : waterAmount + r.maintenance_amount;
    return { ...r, waterAmount, totalAmount };
  });

  const totalWaterAmount = flats.filter(f => !f.is_common).reduce((s,f) => s+f.waterAmount, 0);
  const grandTotal = flats.filter(f => !f.is_common).reduce((s,f) => s+f.totalAmount, 0);
  const totalExpenses = expenses.reduce((s,e) => s+e.amount, 0);
  const balance = finance.total_received - totalExpenses;
  const totalMonthBalance = balance + finance.prev_month_balance;

  return {
    month, flats,
    tanker: { ...tanker, totalTankerCost, perLiterCost, autoLiters },
    expenses,
    finance: { ...finance, totalExpenses, balance, totalMonthBalance },
    summary: { grandTotal, totalWaterAmount }
  };
}

app.get('/api/months', (req, res) => {
  const months = db.prepare(`
    SELECT DISTINCT month FROM water_readings
    UNION SELECT DISTINCT month FROM maintenance_expenses
    UNION SELECT DISTINCT month FROM monthly_finance
    ORDER BY month DESC
  `).all().map(r => r.month);
  res.json(months);
});

app.get('/api/month/:month', (req, res) => res.json(getMonthData(req.params.month)));

app.put('/api/month/:month/reading/:flat_no', (req, res) => {
  const { month, flat_no } = req.params;
  const { final_reading, previous_reading, total_reading, maintenance_amount } = req.body;
  db.prepare(`
    INSERT INTO water_readings (month,flat_no,final_reading,previous_reading,total_reading,maintenance_amount)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(month,flat_no) DO UPDATE SET
      final_reading=excluded.final_reading, previous_reading=excluded.previous_reading,
      total_reading=excluded.total_reading, maintenance_amount=excluded.maintenance_amount
  `).run(month, flat_no, parseFloat(final_reading)||0, parseFloat(previous_reading)||0,
    parseFloat(total_reading)||0, parseFloat(maintenance_amount)||0);
  res.json({ success: true, data: getMonthData(month) });
});

app.put('/api/month/:month/tanker', (req, res) => {
  const { month } = req.params;
  const { no_of_tankers, tanker_cost, total_liters } = req.body;
  db.prepare(`
    INSERT INTO tanker_info (month,no_of_tankers,tanker_cost,total_liters) VALUES (?,?,?,?)
    ON CONFLICT(month) DO UPDATE SET
      no_of_tankers=excluded.no_of_tankers, tanker_cost=excluded.tanker_cost, total_liters=excluded.total_liters
  `).run(month, parseInt(no_of_tankers)||0, parseFloat(tanker_cost)||0, parseFloat(total_liters)||0);
  res.json({ success: true, data: getMonthData(month) });
});

app.post('/api/month/:month/expenses', (req, res) => {
  const { description, amount } = req.body;
  if (!description) return res.status(400).json({ error: 'description required' });
  const r = db.prepare('INSERT INTO maintenance_expenses (month,description,amount) VALUES (?,?,?)')
    .run(req.params.month, description, parseFloat(amount)||0);
  res.json({ success: true, id: r.lastInsertRowid, data: getMonthData(req.params.month) });
});

app.put('/api/month/:month/expenses/:id', (req, res) => {
  const { description, amount } = req.body;
  db.prepare('UPDATE maintenance_expenses SET description=?,amount=? WHERE id=? AND month=?')
    .run(description, parseFloat(amount)||0, req.params.id, req.params.month);
  res.json({ success: true, data: getMonthData(req.params.month) });
});

app.delete('/api/month/:month/expenses/:id', (req, res) => {
  db.prepare('DELETE FROM maintenance_expenses WHERE id=? AND month=?').run(req.params.id, req.params.month);
  res.json({ success: true, data: getMonthData(req.params.month) });
});

app.put('/api/month/:month/finance', (req, res) => {
  const { month } = req.params;
  const { total_received, prev_month_balance, pending_amount, pending_from } = req.body;
  db.prepare(`
    INSERT INTO monthly_finance (month,total_received,prev_month_balance,pending_amount,pending_from)
    VALUES (?,?,?,?,?)
    ON CONFLICT(month) DO UPDATE SET
      total_received=excluded.total_received, prev_month_balance=excluded.prev_month_balance,
      pending_amount=excluded.pending_amount, pending_from=excluded.pending_from
  `).run(month, parseFloat(total_received)||0, parseFloat(prev_month_balance)||0,
    parseFloat(pending_amount)||0, pending_from||'');
  res.json({ success: true, data: getMonthData(month) });
});

app.get('/api/flats', (req, res) => res.json(db.prepare('SELECT * FROM flats ORDER BY sort_order').all()));

app.post('/api/flats', (req, res) => {
  const { flat_no } = req.body;
  if (!flat_no) return res.status(400).json({ error: 'flat_no required' });
  const maxOrder = db.prepare('SELECT MAX(sort_order) as m FROM flats').get().m || 0;
  db.prepare('INSERT OR IGNORE INTO flats (flat_no,sort_order) VALUES (?,?)').run(flat_no, maxOrder+1);
  res.json({ success: true });
});

app.delete('/api/flats/:flat_no', (req, res) => {
  db.prepare('DELETE FROM flats WHERE flat_no=?').run(req.params.flat_no);
  res.json({ success: true });
});

app.get('/api/settings', (req, res) => {
  const s = {};
  db.prepare('SELECT key,value FROM settings').all().forEach(r => s[r.key] = r.value);
  res.json(s);
});

app.put('/api/settings', (req, res) => {
  const u = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  for (const [k,v] of Object.entries(req.body)) u.run(k, String(v));
  res.json({ success: true });
});

// ─── WhatsApp Routes ──────────────────────────────────────────────────────────
app.get('/api/whatsapp/status', (req, res) => {
  res.json({ status: waStatus, qr: waQR, pairingCode: waPairingCode });
});

// Connect via QR code
app.post('/api/whatsapp/connect', async (req, res) => {
  if (waStatus === 'connected') return res.json({ success: true, status: 'connected' });
  waStatus = 'connecting'; waQR = null; waPairingCode = null;
  connectWhatsApp(null).catch(e => { console.error('WA connect error:', e.message); waStatus = 'disconnected'; });
  res.json({ success: true, status: 'connecting' });
});

// Connect via pairing code (phone number — no QR scan needed)
app.post('/api/whatsapp/pair', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone number required with country code e.g. 919876543210' });
  if (waStatus === 'connected') return res.json({ success: true, status: 'connected' });
  waStatus = 'connecting'; waQR = null; waPairingCode = null;
  // Auto-save this number as the send-to number so user doesn't have to enter it twice
  const cleanPhone = phone.replace(/[^0-9]/g, '');
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('waNumber', cleanPhone);
  connectWhatsApp(cleanPhone).catch(e => { console.error('WA pair error:', e.message); waStatus = 'disconnected'; });
  res.json({ success: true, status: 'connecting' });
});

app.post('/api/whatsapp/disconnect', async (req, res) => {
  await disconnectWhatsApp();
  res.json({ success: true });
});

// List WhatsApp groups the connected account is in
app.get('/api/whatsapp/groups', async (req, res) => {
  if (waStatus !== 'connected' || !waSocket)
    return res.status(400).json({ error: 'WhatsApp not connected' });
  try {
    const groups = await waSocket.groupFetchAllParticipating();
    const list = Object.entries(groups)
      .map(([id, g]) => ({ id, name: g.subject || 'Unknown', participants: g.participants?.length || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Report Image Download ─────────────────────────────────────────────────────
app.get('/api/report-image/:month', async (req, res) => {
  try {
    const { month } = req.params;
    const data = getMonthData(month);
    const [y, m2] = month.split('-');
    const mLabel = new Date(+y, +m2-1, 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' });
    const pngBuffer = await generateReportImage(mLabel, data);
    const filename = `Spoorthy-Residency-${month}.png`;
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pngBuffer);
  } catch (err) {
    console.error('Image generation error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/send-whatsapp', async (req, res) => {
  const { month } = req.body;
  if (!month) return res.status(400).json({ error: 'month required' });
  if (waStatus !== 'connected' || !waSocket)
    return res.status(400).json({ error: 'WhatsApp not connected. Please connect first in Settings.' });

  const s = {};
  db.prepare('SELECT key,value FROM settings').all().forEach(r => s[r.key] = r.value);

  // Support multi-recipient list (new) with fallback to single waNumber (old)
  let recipients = [];
  if (s.waRecipients) {
    try { recipients = JSON.parse(s.waRecipients); } catch(e) {}
  }
  if (recipients.length === 0 && s.waNumber) {
    recipients = [{ type: 'number', id: s.waNumber.replace(/[^0-9]/g,''), label: s.waNumber }];
  }
  if (recipients.length === 0)
    return res.status(400).json({ error: 'No WhatsApp recipients configured. Add numbers or groups in Settings.' });

  const data = getMonthData(month);
  const [y, m2] = month.split('-');
  const mLabel = new Date(+y, +m2-1, 1).toLocaleString('en-IN', { month: 'long', year: 'numeric' });

  try {
    const pngBuffer = await generateReportImage(mLabel, data);
    const caption = `🏠 Spoorthy Residency — ${mLabel} Maintenance Report`;
    const results = [];
    for (const r of recipients) {
      try {
        const jid = r.type === 'group'
          ? r.id   // group JID already in format xxx@g.us
          : r.id.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
        await waSocket.sendMessage(jid, { image: pngBuffer, caption, mimetype: 'image/png' });
        results.push({ id: r.id, label: r.label, type: r.type, success: true });
      } catch (err) {
        results.push({ id: r.id, label: r.label, type: r.type, success: false, error: err.message });
      }
    }
    const allOk = results.every(r => r.success);
    res.json({ success: allOk, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function buildWhatsAppMessage(mLabel, data) {
  const { flats, tanker, expenses, finance, summary } = data;
  const nc = flats.filter(f => !f.is_common);
  const fW = n => '₹' + Math.round(n).toLocaleString('en-IN');

  let m = `🏠 *Spoorthy Residency — ${mLabel}*\n`;
  m += `━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;

  m += `*💧 Water Readings & Maintenance*\n\`\`\`\n`;
  m += `Flat    Ltrs   Water    Maint    Total\n`;
  m += `──────────────────────────────────────\n`;
  nc.forEach(f => {
    const fl = f.flat_no.padEnd(6);
    const lr = String(f.total_reading||0).padStart(6);
    const wa = fW(f.waterAmount).padStart(7);
    const ma = fW(f.maintenance_amount).padStart(7);
    const ta = fW(f.totalAmount).padStart(8);
    m += `${fl} ${lr} ${wa} ${ma} ${ta}\n`;
  });
  m += `──────────────────────────────────────\n`;
  m += `Total                        ${fW(summary.grandTotal).padStart(8)}\n\`\`\`\n\n`;

  m += `*🪣 Tanker:* ${tanker.no_of_tankers} × ${fW(tanker.tanker_cost)} = *${fW(tanker.totalTankerCost)}*\n`;
  m += `Per liter cost: ₹${tanker.perLiterCost.toFixed(4)}\n\n`;

  m += `*📋 Maintenance Expenses*\n`;
  expenses.forEach((e, i) => { m += `${i+1}. ${e.description}: *${fW(e.amount)}*\n`; });
  m += `*Total Expenses: ${fW(finance.totalExpenses)}*\n\n`;

  m += `*💰 Financial Summary*\n`;
  m += `Received: *${fW(finance.total_received)}*\n`;
  m += `Expenses: ${fW(finance.totalExpenses)}\n`;
  m += `Balance: *${fW(finance.balance)}*\n`;
  m += `Prev Month Balance: ${fW(finance.prev_month_balance)}\n`;
  m += `*Total Month Balance: ${fW(finance.totalMonthBalance)}*`;

  if (finance.pending_amount > 0 && finance.pending_from) {
    m += `\n\n⚠️ *Pending — Till ${finance.pending_from}*\n*${fW(finance.pending_amount)}*`;
  }
  return m;
}

app.post('/api/send-report', async (req, res) => {
  const { month } = req.body;
  if (!month) return res.status(400).json({ error: 'month required' });

  const data = getMonthData(month);
  const s = {};
  db.prepare('SELECT key,value FROM settings').all().forEach(r => s[r.key] = r.value);
  const emailTo = s.emailTo || process.env.EMAIL_TO;
  if (!emailTo) return res.status(400).json({ error: 'No recipient email configured. Set it in Settings.' });

  const [y, m2] = month.split('-');
  const monthLabel = new Date(parseInt(y), parseInt(m2)-1, 1)
    .toLocaleString('en-IN', { month: 'long', year: 'numeric' });

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.EMAIL_PORT || '587'),
      secure: false,
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
    await transporter.sendMail({
      from: `"Spoorthy Residency" <${process.env.EMAIL_USER}>`,
      to: emailTo,
      subject: `Maintenance Report — ${monthLabel}`,
      html: buildReportHTML(monthLabel, data)
    });
    res.json({ success: true, sentTo: emailTo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function fmt(n) {
  return '₹' + (parseFloat(n)||0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function buildReportHTML(monthLabel, data) {
  const { flats, tanker, expenses, finance, summary } = data;
  const nonCommon = flats.filter(f => !f.is_common);
  const totalLitrs = nonCommon.reduce((s,f) => s+(f.total_reading||0), 0);

  const flatRows = flats.map(f => `
    <tr style="border-bottom:1px solid #e5e7eb;${f.is_common?'background:#fdf4ff;color:#6b7280;':''}">
      <td style="padding:7px 10px;font-weight:600;">${esc(f.flat_no)}</td>
      <td style="padding:7px 10px;text-align:right;">${(f.final_reading||0).toLocaleString('en-IN')}</td>
      <td style="padding:7px 10px;text-align:right;">${(f.previous_reading||0).toLocaleString('en-IN')}</td>
      <td style="padding:7px 10px;text-align:right;font-weight:600;">${(f.total_reading||0).toLocaleString('en-IN')}</td>
      <td style="padding:7px 10px;text-align:right;">${f.is_common?'—':fmt(f.waterAmount)}</td>
      <td style="padding:7px 10px;text-align:right;">${f.is_common?'—':fmt(f.maintenance_amount)}</td>
      <td style="padding:7px 10px;text-align:right;font-weight:700;color:#1a56db;">${f.is_common?'—':fmt(f.totalAmount)}</td>
    </tr>`).join('');

  const expenseRows = expenses.map((e,i) => `
    <tr style="border-bottom:1px solid #f3f4f6;">
      <td style="padding:7px 10px;color:#9ca3af;">${i+1}</td>
      <td style="padding:7px 10px;">${esc(e.description)}</td>
      <td style="padding:7px 10px;text-align:right;font-weight:600;">${fmt(e.amount)}</td>
    </tr>`).join('') || '<tr><td colspan="3" style="padding:12px;text-align:center;color:#9ca3af;">No expenses recorded</td></tr>';

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:20px;background:#f0f4fb;font-family:Arial,sans-serif;font-size:13px;">
<div style="max-width:960px;margin:0 auto;">
  <div style="background:linear-gradient(135deg,#1a56db,#7c3aed);padding:24px 28px;border-radius:12px 12px 0 0;color:#fff;">
    <h1 style="margin:0;font-size:20px;">🏠 Spoorthy Residency Maintenance</h1>
    <p style="margin:4px 0 0;opacity:.85;font-size:15px;">${esc(monthLabel)} — Monthly Report</p>
  </div>
  <div style="background:#fff;padding:20px 24px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;">
    <table style="width:100%;border-collapse:collapse;"><tr>
      <td style="width:60%;vertical-align:top;padding-right:20px;">
        <p style="margin:0 0 10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#374151;font-size:12px;">Water Readings &amp; Maintenance</p>
        <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;font-size:12px;">
          <thead><tr style="background:#f9fafb;">
            <th style="padding:8px 10px;text-align:left;font-weight:700;">Flat</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Final</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Previous</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Total Ltrs</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Water Amt</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Maint.</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Total Amt</th>
          </tr></thead>
          <tbody>${flatRows}</tbody>
          <tfoot><tr style="background:#e8f0fd;font-weight:700;border-top:2px solid #c7d7f5;">
            <td colspan="3" style="padding:9px 10px;">Total Amount</td>
            <td style="padding:9px 10px;text-align:right;">${totalLitrs.toLocaleString('en-IN')}</td>
            <td style="padding:9px 10px;text-align:right;">${fmt(summary.totalWaterAmount)}</td>
            <td></td>
            <td style="padding:9px 10px;text-align:right;color:#1a56db;">${fmt(summary.grandTotal)}</td>
          </tr></tfoot>
        </table>
        <div style="margin-top:12px;background:#eff4ff;border-radius:8px;padding:12px 14px;font-size:12px;">
          <strong style="color:#1e3a8a;">Water Tanker Details</strong>
          <table style="width:100%;margin-top:6px;border-collapse:collapse;">
            <tr>
              <td style="color:#6b7280;padding:3px 0;">No. of Tankers</td><td style="font-weight:700;text-align:right;">${tanker.no_of_tankers}</td>
              <td style="color:#6b7280;padding:3px 0 3px 16px;">Cost / Tanker</td><td style="font-weight:700;text-align:right;">${fmt(tanker.tanker_cost)}</td>
            </tr>
            <tr>
              <td style="color:#6b7280;padding:3px 0;">Total Cost</td><td style="font-weight:700;color:#1a56db;text-align:right;">${fmt(tanker.totalTankerCost)}</td>
              <td style="color:#6b7280;padding:3px 0 3px 16px;">Total Liters</td><td style="font-weight:700;text-align:right;">${(tanker.total_liters||tanker.autoLiters).toLocaleString('en-IN')}</td>
            </tr>
            <tr><td style="color:#6b7280;">Per Liter Cost</td><td colspan="3" style="font-weight:700;color:#7c3aed;text-align:right;">₹${tanker.perLiterCost.toFixed(4)}</td></tr>
          </table>
        </div>
      </td>
      <td style="width:40%;vertical-align:top;padding-left:20px;border-left:2px solid #e5e7eb;">
        <p style="margin:0 0 10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#374151;font-size:12px;">Maintenance Expenses</p>
        <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;font-size:12px;">
          <thead><tr style="background:#f9fafb;">
            <th style="padding:8px 10px;text-align:left;font-weight:700;">S.No</th>
            <th style="padding:8px 10px;text-align:left;font-weight:700;">Description</th>
            <th style="padding:8px 10px;text-align:right;font-weight:700;">Amount</th>
          </tr></thead>
          <tbody>${expenseRows}</tbody>
          <tfoot><tr style="background:#f9fafb;font-weight:700;border-top:2px solid #e5e7eb;">
            <td colspan="2" style="padding:9px 10px;">Total</td>
            <td style="padding:9px 10px;text-align:right;color:#dc2626;">${fmt(finance.totalExpenses)}</td>
          </tr></tfoot>
        </table>
        <div style="margin-top:12px;background:#f9fafb;border-radius:8px;padding:12px 14px;font-size:12px;">
          <table style="width:100%;border-collapse:collapse;">
            <tr><td style="padding:5px 0;">Total Amount Received</td><td style="text-align:right;font-weight:600;">${fmt(finance.total_received)}</td></tr>
            <tr><td style="padding:5px 0;color:#6b7280;">Month Expenses</td><td style="text-align:right;color:#dc2626;">${fmt(finance.totalExpenses)}</td></tr>
            <tr style="border-top:2px solid #e5e7eb;font-weight:700;">
              <td style="padding:8px 0 4px;">Balance</td>
              <td style="text-align:right;color:${finance.balance>=0?'#16a34a':'#dc2626'};">${fmt(finance.balance)}</td>
            </tr>
            <tr><td style="padding:4px 0;color:#9ca3af;font-size:11px;">Previous Month Balance</td><td style="text-align:right;color:#9ca3af;">${fmt(finance.prev_month_balance)}</td></tr>
            <tr style="font-weight:700;">
              <td style="padding:5px 0;font-size:13px;">Total Month Balance</td>
              <td style="text-align:right;font-size:14px;color:#1a56db;">${fmt(finance.totalMonthBalance)}</td>
            </tr>
          </table>
        </div>
        ${finance.pending_amount > 0 ? `
        <div style="margin-top:10px;background:#fef3c7;border:2px solid #f59e0b;border-radius:8px;padding:10px 14px;text-align:center;">
          <div style="color:#92400e;font-weight:700;font-size:12px;">⚠️ Pending — Till ${esc(finance.pending_from)}</div>
          <div style="font-size:18px;font-weight:700;color:#b45309;margin-top:4px;">${fmt(finance.pending_amount)}</div>
        </div>` : ''}
      </td>
    </tr></table>
  </div>
  <p style="text-align:center;color:#9ca3af;font-size:11px;margin-top:12px;">Generated by Spoorthy Residency Expense Tracker</p>
</div></body></html>`;
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n✓ Spoorthy Residency Tracker → http://localhost:${PORT}\n`));
