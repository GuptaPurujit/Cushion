// Cushion — iOS home-screen widget (Scriptable).
// Shows "still to set aside" live, reading a PUBLISHED summary CSV from your Sheet.
// No Google login needed. Does not touch your Apps Script code.
//
// SETUP:
// 1. In the Sheet, add a "Widget" tab with these cells (labels col A, values col B):
//      A1 charged         B1 =SUMIF(Spend!I:I,"debit",Spend!B:B)
//      A2 credits         B2 =SUMIF(Spend!I:I,"credit",Spend!B:B)
//      A3 transferred     B3 =SUM(Fund!B2:B)
//      A4 stillToSetAside B4 =B1-B2-B3
//      A5 updated         B5 =TEXT(NOW(),"yyyy-mm-dd HH:mm")
// 2. File -> Share -> Publish to web -> select the "Widget" sheet -> CSV -> Publish.
//    Paste that URL below.
// 3. Scriptable: new script, paste this, Run to preview. Then long-press home
//    screen -> + -> Scriptable -> Medium -> pick this script.

const CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vS1yxGG3o-kNRrhYZEHpprc4RDKv8njY-k7j1SBut4bFa05vo8A56dBLzFQ8Exu1lkmahOqxSWrmmPT/pub?gid=875431112&single=true&output=csv";

// Cushion palette
const INK = new Color("#0B1F1B"), INK2 = new Color("#16362E");
const PAPER = new Color("#F1EAD8"), BRASS = new Color("#CBA54C");
const DIM = new Color("#A7B5A5"), MINT = new Color("#63D2A4");

function inr(n) {
  const v = Math.round(Math.abs(n));
  return "₹" + v.toLocaleString("en-IN");
}

// Robust number parse: strips ₹, commas, spaces, quotes — anything non-numeric.
// Google may publish currency-formatted cells as "₹17,501.13".
function num(s) {
  const n = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, ""));
  return isNaN(n) ? 0 : n;
}

// Quote-aware CSV line split (handles "17,880.13" with an inner comma).
function splitCsv(line) {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { q = !q; }
    else if (c === "," && !q) { out.push(cur); cur = ""; }
    else { cur += c; }
  }
  out.push(cur);
  return out.map(x => x.trim());
}

// Tolerant parse: supports BOTH layouts.
//  - Horizontal: row0 = keys, row1 = values  (labels across the top)
//  - Vertical:   each row = label,value      (labels down column A)
function parseSummary(text) {
  const rows = text.trim().split(/\r?\n/).map(splitCsv);
  const map = {};
  const notNum = v => isNaN(parseFloat(String(v).replace(/[^0-9.\-]/g, "")));
  // Horizontal only if row0's 2nd cell is ALSO a label (non-numeric). In a
  // vertical sheet row0 is [label, value], so the 2nd cell is numeric.
  if (rows.length >= 2 && rows[0].length >= 2 && notNum(rows[0][0]) && notNum(rows[0][1])) {
    // Horizontal: zip header row to the value row.
    rows[0].forEach((k, i) => { map[k.trim()] = (rows[1][i] || "").trim(); });
  } else {
    // Vertical: label in col 0, value in col 1.
    rows.forEach(r => { if (r.length >= 2) map[r[0].trim()] = r[1].trim(); });
  }
  return map;
}

async function load() {
  const req = new Request(CSV_URL);
  const text = await req.loadString();
  return parseSummary(text);
}

function buildWidget(d) {
  const charged = num(d.charged), credits = num(d.credits), transferred = num(d.transferred);
  const sta = charged - credits - transferred;   // computed, not read (robust to a broken cell)
  const covered = sta <= 0.5;

  const w = new ListWidget();
  w.backgroundColor = INK;
  const grad = new LinearGradient();
  grad.colors = [INK2, INK];
  grad.locations = [0, 1];
  w.backgroundGradient = grad;
  w.setPadding(16, 18, 16, 18);

  const eyebrow = w.addText(covered ? "YOU’RE COVERED" : "STILL TO SET ASIDE");
  eyebrow.font = Font.semiboldSystemFont(10);
  eyebrow.textColor = BRASS;

  w.addSpacer(6);

  const amt = w.addText(covered ? (sta < -0.5 ? "+" + inr(sta) : "₹0") : inr(sta));
  amt.font = Font.boldSystemFont(38);
  amt.textColor = covered ? MINT : PAPER;

  w.addSpacer(4);

  // charged - credits - transferred, one small line
  const line = w.addText(
    inr(charged) + " charged  ·  " + inr(transferred) + " set aside"
  );
  line.font = Font.systemFont(11);
  line.textColor = DIM;

  w.addSpacer();

  const foot = w.addText("Cushion · " + (d.updated || ""));
  foot.font = Font.systemFont(9);
  foot.textColor = DIM;

  return w;
}

function errorWidget(msg) {
  const w = new ListWidget();
  w.backgroundColor = INK;
  w.setPadding(16, 18, 16, 18);
  const t = w.addText("Cushion");
  t.font = Font.semiboldSystemFont(12); t.textColor = BRASS;
  w.addSpacer(6);
  const e = w.addText(msg);
  e.font = Font.systemFont(12); e.textColor = PAPER;
  return w;
}

let widget;
try {
  const d = await load();
  widget = buildWidget(d);
} catch (e) {
  widget = errorWidget("Can’t load data. Check the published CSV URL.");
}

if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentMedium();  // preview when run inside the app
}
Script.complete();
