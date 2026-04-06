'use strict';
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
const path = require('path');

// Register SFNS (San Francisco) — supports ₹ rupee symbol and all Latin characters
try {
  GlobalFonts.registerFromPath('/System/Library/Fonts/SFNS.ttf', 'SFNS');
  GlobalFonts.registerFromPath('/System/Library/Fonts/SFNSMono.ttf', 'SFNSMono');
} catch (e) {
  // Fonts not available — fall back to default
}

const FONT = 'SFNS, sans-serif';

// ─── Constants (logical pixels — canvas renders at SCALE × for sharpness) ─────
const SCALE    = 3;      // 3× retina — crisp on all phones
const W        = 1160;   // logical width
const PAD      = 30;
const HDR_H    = 100;
const ROW_H    = 34;
const THEAD_H  = 38;
const TFOOT_H  = 38;
const SECTION_GAP = 18;
const LEFT_W   = 700;
const RIGHT_W  = W - LEFT_W - PAD * 3;

// Colours
const C = {
  blue:    '#1a56db',
  purple:  '#7c3aed',
  blueLt:  '#e8f0fd',
  blueBox: '#eff4ff',
  red:     '#dc2626',
  green:   '#16a34a',
  amber:   '#f59e0b',
  amberLt: '#fef3c7',
  white:   '#ffffff',
  bg:      '#f0f4fb',
  border:  '#d1d9e6',
  muted:   '#64748b',
  text:    '#1e293b',
  thead:   '#f1f5fb',
  tfoot:   '#e8f0fd',
  common:  '#fdf4ff',
};

function fmtR(n) {
  return '₹' + (Math.round(parseFloat(n) || 0)).toLocaleString('en-IN');
}
function fmtN(n) {
  return (parseFloat(n) || 0).toLocaleString('en-IN');
}

// ─── Drawing helpers ──────────────────────────────────────────────────────────
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function text(ctx, str, x, y, opts = {}) {
  const { align = 'left', color = C.text, font = `15px ${FONT}`, maxW } = opts;
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  let s = String(str);
  if (maxW) {
    while (ctx.measureText(s).width > maxW && s.length > 1) s = s.slice(0, -1);
    if (s !== String(str)) s = s.slice(0, -1) + '…';
  }
  ctx.fillText(s, x, y);
}

// Draw a full table — returns next Y after table
function drawTable(ctx, x, y, cols, rows, { footerRow } = {}) {
  const tableW = cols.reduce((s, c) => s + c.w, 0);

  // Header row
  ctx.fillStyle = C.thead;
  ctx.fillRect(x, y, tableW, THEAD_H);
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(x, y, tableW, THEAD_H);

  let cx = x;
  cols.forEach(col => {
    const tx = col.align === 'right' ? cx + col.w - 10 : cx + 10;
    text(ctx, col.label, tx, y + THEAD_H / 2, {
      font: 'bold 12px SFNS, sans-serif',
      color: C.muted,
      align: col.align || 'left',
    });
    cx += col.w;
  });
  y += THEAD_H;

  // Data rows
  rows.forEach((row, ri) => {
    const bg = row.bg || (ri % 2 === 1 ? '#f8fafd' : C.white);
    ctx.fillStyle = bg;
    ctx.fillRect(x, y, tableW, ROW_H);
    ctx.strokeStyle = C.border;
    ctx.lineWidth = 0.5;
    ctx.strokeRect(x, y, tableW, ROW_H);

    cx = x;
    row.cells.forEach((cell, ci) => {
      const col = cols[ci];
      const val = cell?.val ?? cell ?? '';
      const tx = col.align === 'right' ? cx + col.w - 10 : cx + 10;
      text(ctx, val, tx, y + ROW_H / 2, {
        font: cell?.bold ? 'bold 14px SFNS, sans-serif' : '14px SFNS, sans-serif',
        color: cell?.color || C.text,
        align: col.align || 'left',
        maxW: col.w - 14,
      });
      cx += col.w;
    });
    y += ROW_H;
  });

  // Footer row
  if (footerRow) {
    ctx.fillStyle = C.tfoot;
    ctx.fillRect(x, y, tableW, TFOOT_H);
    ctx.strokeStyle = C.border;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, tableW, TFOOT_H);

    cx = x;
    footerRow.forEach((cell, ci) => {
      const col = cols[ci];
      const val = cell?.val ?? cell ?? '';
      const tx = col.align === 'right' ? cx + col.w - 10 : cx + 10;
      text(ctx, val, tx, y + TFOOT_H / 2, {
        font: 'bold 14px SFNS, sans-serif',
        color: cell?.color || C.text,
        align: col.align || 'left',
      });
      cx += col.w;
    });
    y += TFOOT_H;
  }

  return y;
}

// ─── Main generator ───────────────────────────────────────────────────────────
async function generateReportImage(monthLabel, data) {
  const { flats, tanker, expenses, finance, summary } = data;
  const nonCommon = flats.filter(f => !f.is_common);

  // Pre-calculate total content height
  const leftTableH = THEAD_H + flats.length * ROW_H + TFOOT_H;
  const tankerBoxH  = 120;
  const leftH = leftTableH + SECTION_GAP + tankerBoxH;

  const expTableH = THEAD_H + Math.max(expenses.length, 1) * ROW_H + TFOOT_H;
  const finBoxH   = 240;
  const pendBoxH  = finance.pending_amount > 0 ? 80 : 0;
  const rightH    = expTableH + SECTION_GAP + finBoxH + (pendBoxH ? SECTION_GAP + pendBoxH : 0);

  const contentH = Math.max(leftH, rightH);
  const H = HDR_H + PAD * 2 + contentH + 50;

  // Create canvas at physical size (SCALE × logical)
  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx    = canvas.getContext('2d');

  // Scale all drawing calls — from here on use logical coordinates
  ctx.scale(SCALE, SCALE);

  // ── Background ──────────────────────────────────────────────────────────────
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);

  // ── Header gradient ─────────────────────────────────────────────────────────
  const grad = ctx.createLinearGradient(0, 0, W, HDR_H);
  grad.addColorStop(0, '#1a56db');
  grad.addColorStop(1, '#7c3aed');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, HDR_H);

  // White overlay stripe at bottom of header for polish
  ctx.fillStyle = 'rgba(255,255,255,0.07)';
  ctx.fillRect(0, HDR_H - 4, W, 4);

  text(ctx, '🏠  Spoorthy Residency', PAD, HDR_H * 0.32, {
    font: 'bold 26px SFNS, sans-serif', color: '#ffffff',
  });
  text(ctx, monthLabel + ' — Maintenance Report', PAD, HDR_H * 0.68, {
    font: '17px SFNS, sans-serif', color: 'rgba(255,255,255,0.85)',
  });

  // Grand Total badge (top-right in header)
  const badge = `Grand Total: ${fmtR(summary.grandTotal)}`;
  ctx.font = 'bold 14px SFNS, sans-serif';
  const bw = ctx.measureText(badge).width + 32;
  const bx = W - PAD - bw;
  const by = (HDR_H - 34) / 2;
  roundRect(ctx, bx, by, bw, 34, 17);
  ctx.fillStyle = 'rgba(255,255,255,0.25)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 1;
  ctx.stroke();
  text(ctx, badge, bx + bw / 2, by + 17, {
    font: 'bold 14px SFNS, sans-serif', color: '#fff', align: 'center',
  });

  // ── Main white card ───────────────────────────────────────────────────────────
  const cardY = HDR_H + PAD;
  roundRect(ctx, PAD, cardY, W - PAD * 2, H - cardY - PAD, 14);
  ctx.fillStyle = C.white;
  ctx.fill();
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  const innerY = cardY + PAD;
  const leftX  = PAD * 2;
  const rightX = leftX + LEFT_W + PAD;

  // ── LEFT panel label ──────────────────────────────────────────────────────────
  text(ctx, 'WATER READINGS & MAINTENANCE', leftX, innerY - 10, {
    font: 'bold 12px SFNS, sans-serif', color: C.muted,
  });

  // ── Water Readings Table ──────────────────────────────────────────────────────
  const waterCols = [
    { label: 'Flat No',       w: 104, align: 'left'  },
    { label: 'Final Reading', w: 104, align: 'right' },
    { label: 'Prev Reading',  w: 104, align: 'right' },
    { label: 'Total Ltrs',   w: 94,  align: 'right' },
    { label: 'Water Amt',    w: 100, align: 'right' },
    { label: 'Maint Amt',    w: 100, align: 'right' },
    { label: 'Total Amt',    w: 94,  align: 'right' },
  ];

  const waterRows = flats.map(f => ({
    bg: f.is_common ? C.common : undefined,
    cells: [
      { val: f.flat_no, bold: true },
      { val: fmtN(f.final_reading) },
      { val: fmtN(f.previous_reading) },
      { val: fmtN(f.total_reading), bold: true },
      { val: f.is_common ? '—' : fmtR(f.waterAmount), color: f.is_common ? C.muted : C.blue },
      { val: f.is_common ? '—' : fmtR(f.maintenance_amount), color: f.is_common ? C.muted : C.text },
      { val: f.is_common ? '—' : fmtR(f.totalAmount), bold: !f.is_common, color: f.is_common ? C.muted : C.blue },
    ],
  }));

  const totLtrs = nonCommon.reduce((s, f) => s + (f.total_reading || 0), 0);
  const waterFoot = [
    { val: 'Total Amount', bold: true },
    '', '',
    { val: fmtN(totLtrs), bold: true },
    { val: fmtR(summary.totalWaterAmount), bold: true, color: C.blue },
    '',
    { val: fmtR(summary.grandTotal), bold: true, color: C.blue },
  ];

  let ly = drawTable(ctx, leftX, innerY + 8, waterCols, waterRows, { footerRow: waterFoot });

  // ── Tanker Box ────────────────────────────────────────────────────────────────
  ly += SECTION_GAP;
  roundRect(ctx, leftX, ly, LEFT_W, tankerBoxH, 10);
  ctx.fillStyle = C.blueBox;
  ctx.fill();
  ctx.strokeStyle = '#c7d7f5';
  ctx.lineWidth = 1;
  ctx.stroke();

  text(ctx, 'WATER TANKER DETAILS', leftX + 16, ly + 20, {
    font: 'bold 12px SFNS, sans-serif', color: '#1e3a8a',
  });

  const tFields = [
    ['No. of Tankers', String(tanker.no_of_tankers)],
    ['Cost / Tanker',  fmtR(tanker.tanker_cost)],
    ['Total Cost',     fmtR(tanker.totalTankerCost)],
    ['Total Liters',   fmtN(tanker.total_liters > 0 ? tanker.total_liters : tanker.autoLiters)],
    ['Per Liter Cost', '₹' + (tanker.perLiterCost || 0).toFixed(4)],
  ];
  const tColW = LEFT_W / 3;
  tFields.forEach((f, i) => {
    const tx = leftX + 16 + (i % 3) * tColW;
    const ty = ly + 44 + Math.floor(i / 3) * 38;
    text(ctx, f[0], tx, ty, { font: '12px SFNS, sans-serif', color: C.muted });
    text(ctx, f[1], tx, ty + 18, { font: 'bold 15px SFNS, sans-serif', color: C.blue });
  });

  // ── Divider between panels ────────────────────────────────────────────────────
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rightX - PAD / 2, innerY);
  ctx.lineTo(rightX - PAD / 2, innerY + contentH);
  ctx.stroke();

  // ── RIGHT panel label ─────────────────────────────────────────────────────────
  text(ctx, 'MAINTENANCE EXPENSES', rightX, innerY - 10, {
    font: 'bold 12px SFNS, sans-serif', color: C.muted,
  });

  // ── Expenses Table ────────────────────────────────────────────────────────────
  const descW = RIGHT_W - 40 - 110;
  const expCols = [
    { label: '#',           w: 40,   align: 'left'  },
    { label: 'Description', w: descW, align: 'left'  },
    { label: 'Amount',      w: 110,  align: 'right' },
  ];

  const expRows = expenses.length
    ? expenses.map((e, i) => ({
        cells: [
          { val: String(i + 1), color: C.muted },
          { val: e.description },
          { val: fmtR(e.amount), bold: true },
        ],
      }))
    : [{ cells: [{ val: '' }, { val: 'No expenses recorded', color: C.muted }, { val: '' }] }];

  const expFoot = [
    '',
    { val: 'Total', bold: true },
    { val: fmtR(finance.totalExpenses), bold: true, color: C.red },
  ];

  let ry = drawTable(ctx, rightX, innerY + 8, expCols, expRows, { footerRow: expFoot });

  // ── Financial Summary Box ──────────────────────────────────────────────────────
  ry += SECTION_GAP;

  roundRect(ctx, rightX, ry, RIGHT_W, finBoxH, 10);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  text(ctx, 'FINANCIAL SUMMARY', rightX + 16, ry + 18, {
    font: 'bold 12px SFNS, sans-serif', color: C.muted,
  });

  // Separator line under title
  ctx.strokeStyle = C.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rightX + 12, ry + 32);
  ctx.lineTo(rightX + RIGHT_W - 12, ry + 32);
  ctx.stroke();

  const finLines = [
    { label: 'Total Amount Received', val: fmtR(finance.total_received),    color: C.text,  bold: false },
    { label: 'Month Expenses',        val: fmtR(finance.totalExpenses),      color: C.red,   bold: false },
    { label: 'Balance',               val: fmtR(finance.balance),            color: finance.balance >= 0 ? C.green : C.red, bold: true },
    { sep: true },
    { label: 'Prev Month Balance',    val: fmtR(finance.prev_month_balance), color: C.muted, bold: false },
    { label: `Total Month Balance — ${monthLabel}`, val: fmtR(finance.totalMonthBalance), color: C.blue, bold: true },
  ];

  let fy = ry + 42;
  finLines.forEach(row => {
    if (row.sep) {
      ctx.strokeStyle = C.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rightX + 12, fy + 6);
      ctx.lineTo(rightX + RIGHT_W - 12, fy + 6);
      ctx.stroke();
      fy += 18;
      return;
    }
    // Row background highlight for bold rows
    if (row.bold) {
      ctx.fillStyle = 'rgba(26,86,219,0.05)';
      ctx.fillRect(rightX + 8, fy - 2, RIGHT_W - 16, 28);
    }
    text(ctx, row.label, rightX + 16, fy + 10, {
      font: row.bold ? 'bold 14px SFNS, sans-serif' : '13px SFNS, sans-serif',
      color: row.bold ? C.text : C.muted,
    });
    text(ctx, row.val, rightX + RIGHT_W - 14, fy + 10, {
      font: row.bold ? 'bold 15px SFNS, sans-serif' : '14px SFNS, sans-serif',
      color: row.color, align: 'right',
    });
    fy += row.bold ? 32 : 28;
  });

  // ── Pending Box ───────────────────────────────────────────────────────────────
  if (finance.pending_amount > 0 && finance.pending_from) {
    const pendY = ry + finBoxH + SECTION_GAP;
    roundRect(ctx, rightX, pendY, RIGHT_W, pendBoxH, 10);
    ctx.fillStyle = C.amberLt;
    ctx.fill();
    ctx.strokeStyle = C.amber;
    ctx.lineWidth = 2;
    ctx.stroke();

    text(ctx, `⚠️  Pending — Till ${finance.pending_from}`, rightX + RIGHT_W / 2, pendY + 24, {
      font: 'bold 13px SFNS, sans-serif', color: '#92400e', align: 'center',
    });
    text(ctx, fmtR(finance.pending_amount), rightX + RIGHT_W / 2, pendY + 54, {
      font: 'bold 22px SFNS, sans-serif', color: '#b45309', align: 'center',
    });
  }

  // ── Footer ────────────────────────────────────────────────────────────────────
  text(ctx, 'Generated by Spoorthy Residency Expense Tracker', W / 2, H - 22, {
    font: '12px SFNS, sans-serif', color: C.muted, align: 'center',
  });

  return canvas.toBuffer('image/png');
}

module.exports = { generateReportImage };
