/**
 * Free credit-card spend tracker — Option B (multi-account, one Sheet) with
 * fully-automatic AI extraction via the free Gemini API. $0, no hosting.
 *
 * Runs daily at midnight IST (installDailyTrigger). Finds bank-alert emails
 * by sender, asks Gemini to extract amount/merchant/bank/card/type/category
 * as JSON. Captures BOTH debits (spends) and credits (payments/refunds).
 * Handles Gemini free-tier rate limits: retry w/ backoff, then defer the row
 * (raw-only) and retry it on the next run — nothing is ever lost.
 *
 * The web app (Index.html) can WRITE BACK to the sheet: edit a row, delete a
 * row, or add a manual transaction — all via the functions at the bottom.
 *
 * SETUP:
 * 1. Free Gemini key: https://aistudio.google.com/apikey -> Create key.
 * 2. Apps Script: Project Settings -> Script Properties -> add
 *    GEMINI_API_KEY = <your key>.
 * 3. ONE Google Sheet, tab "Spend", header row (exact order):
 *      Date | Amount | Merchant | Bank | Card | MsgId | Account | Raw | Type | Category
 *    Put its ID (from /d/<SHEET_ID>/edit) into SHEET_ID below.
 * 4. Paste this as Code.gs (+ Index.html). List alert senders in SENDERS.
 * 5. Run installDailyTrigger() once (authorize). Or add a daily 12am trigger.
 * 6. Deploy -> New deployment -> Web app -> Execute as: me, Access: only me.
 */

const SHEET_ID = '19VggM9K88CdQrtTsbej_eNRqrvEVn-DyomLbMGq1-xE';    // shared Sheet URL
const TAB = 'Spend';
const TAB_FUND = 'Fund';                         // ledger of transfers into your CC sinking fund
const LOOKBACK_DAYS = 4;                         // daily run: few-day buffer for late mail / missed runs (dedup makes re-scans free)
const GEMINI_MODEL = 'gemini-3.5-flash-lite';    // free tier ~15 RPM / ~1000 RPD
const MAX_PER_RUN = 30;                          // cap Gemini calls/run; leftovers drain next run
const CALL_SPACING_MS = 1500;                    // gentle pacing to stay under RPM
const MAX_RETRIES = 3;                           // per-row retries on 429/5xx
const IST = 'Asia/Kolkata';                      // day grouping is by IST calendar date

// Category list the AI must choose from (keeps categories consistent/queryable).
const CATEGORIES = ['Food & Dining', 'Groceries', 'Shopping', 'Travel', 'Transport',
  'Bills & Utilities', 'Entertainment', 'Health', 'Fuel', 'Cash', 'Payment', 'Other'];

// Column indices (1-based) matching the header above.
const COL = { DATE: 1, AMOUNT: 2, MERCHANT: 3, BANK: 4, CARD: 5, MSGID: 6, ACCOUNT: 7, RAW: 8, TYPE: 9, CATEGORY: 10 };

// Alert senders to search. Just email addresses — add a bank = add an address.
const SENDERS = [
  // 'alerts@hdfcbank.net',        // TUNE to your real HDFC CC alert sender
  'credit_cards@icici.bank.in',
  // 'cardalerts@axisbank.com',
  'donotreply@bobcard.in'
];

function sheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ss.getSheetByName(TAB);
  if (!sh) throw new Error('No tab named "' + TAB + '" in the sheet. Rename your tab to "' + TAB + '" (found: ' + ss.getSheets().map(s => s.getName()).join(', ') + ').');
  return sh;
}

// Fund tab holds one row per transfer you move into the sinking fund.
function fundSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ss.getSheetByName(TAB_FUND);
  if (!sh) throw new Error('No tab named "' + TAB_FUND + '". Create a tab named "' + TAB_FUND + '" with header: When | Amount | Note.');
  return sh;
}

function query_() {
  const s = SENDERS.map(x => x.trim()).filter(String);
  return 'newer_than:' + LOOKBACK_DAYS + 'd from:{' + s.join(' ') + '}';
}

/**
 * Ask Gemini to extract structured fields from raw email text.
 * Returns the parsed object, or null on non-transient failure.
 * Throws RATE_LIMIT after exhausting retries on 429/5xx so the caller defers.
 */
function extractWithGemini_(text) {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('Set GEMINI_API_KEY in Script Properties.');

  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    GEMINI_MODEL + ':generateContent?key=' + encodeURIComponent(key);

  const payload = {
    contents: [{ parts: [{
      text: 'Extract the credit-card transaction from this bank email.\n' +
        'amount = the transaction amount as a plain positive number (no symbol/commas).\n' +
        'merchant = the merchant/description (for a payment/refund use the source, e.g. "Card payment").\n' +
        'bank = bank name (e.g. HDFC, ICICI, Axis, BOB).\n' +
        'card = last 4 digits.\n' +
        'type = "debit" if money was SPENT/charged (a purchase), or "credit" if money ' +
        'came INTO the card — a payment you made TO the card, a refund, or a reversal.\n' +
        'category = best fit from this list based on the merchant: ' + CATEGORIES.join(', ') +
        '. Use "Payment" for credits that are card payments; "Other" if unsure.\n' +
        'Set isTransaction=true for ANY real money movement (debit or credit). ' +
        'Set isTransaction=false only for non-money emails: OTP, statement generated, ' +
        'due-date reminder, promo/marketing.\n\nEMAIL:\n' + text,
    }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          isTransaction: { type: 'BOOLEAN' },
          amount: { type: 'NUMBER' },
          merchant: { type: 'STRING' },
          bank: { type: 'STRING' },
          card: { type: 'STRING' },
          type: { type: 'STRING', enum: ['debit', 'credit'] },
          category: { type: 'STRING', enum: CATEGORIES },
        },
        required: ['isTransaction', 'amount', 'merchant', 'bank', 'card', 'type', 'category'],
      },
    },
  };

  const opts = {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify(payload), muteHttpExceptions: true,
  };

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = UrlFetchApp.fetch(url, opts);
    const code = res.getResponseCode();

    if (code === 200) {
      const jsonText = JSON.parse(res.getContentText()).candidates[0].content.parts[0].text;
      return JSON.parse(jsonText);
    }
    if (code === 429 || code >= 500) {
      if (attempt === MAX_RETRIES) throw new Error('RATE_LIMIT');
      const retryAfter = Number(res.getHeaders()['Retry-After']) || 0;
      const backoff = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt) * 1000;
      Utilities.sleep(backoff);
      continue;
    }
    Logger.log('Gemini error ' + code + ': ' + res.getContentText());
    return null;
  }
  return null;
}

// Normalize type; anything not "credit" is treated as a debit (spend).
function type_(r) { return String(r.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit'; }
function category_(r) { return CATEGORIES.indexOf(r.category) !== -1 ? r.category : 'Other'; }

/** Writes parsed fields into an existing row (Amount..Card, Type, Category). */
function writeParsed_(sheet, row, r) {
  sheet.getRange(row, COL.AMOUNT, 1, 4)
    .setValues([[r.amount, r.merchant || '', r.bank || '', r.card || '']]);
  sheet.getRange(row, COL.TYPE, 1, 2).setValues([[type_(r), category_(r)]]);
}

function pullSpend() {
  const account = Session.getActiveUser().getEmail();
  const lock = LockService.getScriptLock();
  // ponytail: 30s lock so concurrent triggers can't race the append.
  lock.waitLock(30000);
  try {
    const sheet = sheet_();
    const data = sheet.getDataRange().getValues();  // includes header at index 0
    const seen = new Set(data.slice(1).map(r => r[COL.MSGID - 1]).filter(String));

    let calls = 0, added = 0, filled = 0, deferred = 0;

    // 1) Retry previously-deferred rows: have a MsgId but blank Amount.
    for (let i = 1; i < data.length && calls < MAX_PER_RUN; i++) {
      const r = data[i];
      const hasId = r[COL.MSGID - 1], noAmount = r[COL.AMOUNT - 1] === '' || r[COL.AMOUNT - 1] == null;
      const raw = r[COL.RAW - 1];
      if (!hasId || !noAmount || !raw) continue;

      const parsed = tryExtract_(String(raw));
      calls++;
      if (parsed === 'DEFER') { deferred++; continue; }
      if (parsed && parsed.isTransaction && parsed.amount) { writeParsed_(sheet, i + 1, parsed); filled++; }
      if (calls < MAX_PER_RUN) Utilities.sleep(CALL_SPACING_MS);
    }

    // 2) New mail.
    const threads = GmailApp.search(query_(), 0, 200);
    outer:
    for (const thread of threads) {
      for (const msg of thread.getMessages()) {
        const id = msg.getId();
        if (seen.has(id)) continue;
        if (calls >= MAX_PER_RUN) break outer;

        const raw = msg.getPlainBody().slice(0, 45000);
        const parsed = tryExtract_(raw);
        calls++;
        seen.add(id);

        if (parsed === 'DEFER') {
          sheet.appendRow([msg.getDate(), '', '', '', '', id, account, raw, '', '']);
          deferred++;
        } else if (parsed && parsed.isTransaction && parsed.amount) {
          sheet.appendRow([msg.getDate(), parsed.amount, parsed.merchant || '',
            parsed.bank || '', parsed.card || '', id, account, raw, type_(parsed), category_(parsed)]);
          added++;
        } else {
          // Not a transaction — record raw-only (Amount 0) so we don't re-call Gemini.
          sheet.appendRow([msg.getDate(), 0, '', '', '', id, account, raw, '', '']);
        }
        if (calls < MAX_PER_RUN) Utilities.sleep(CALL_SPACING_MS);
      }
    }

    Logger.log('calls=' + calls + ' newTxn=' + added + ' backfilled=' + filled +
      ' deferred=' + deferred + ' for ' + account +
      (calls >= MAX_PER_RUN ? ' (hit MAX_PER_RUN; rest next run)' : ''));
  } finally {
    lock.releaseLock();
  }
}

/** Wraps extractWithGemini_: returns 'DEFER' on rate-limit exhaustion. */
function tryExtract_(raw) {
  try {
    return extractWithGemini_(raw);
  } catch (e) {
    if (String(e.message).indexOf('RATE_LIMIT') !== -1) return 'DEFER';
    throw e;  // real bug (e.g. missing key) — surface it
  }
}

// Public URL of the tab favicon. MUST end in .png/.ico (Apps Script rejects
// data URIs and extensionless URLs). Commit cushion-icon.png to a GitHub repo
// and paste its raw URL here, e.g.:
//   https://raw.githubusercontent.com/<user>/<repo>/main/cushion-icon.png
const FAVICON_URL = 'https://raw.githubusercontent.com/GuptaPurujit/Cushion/master/cushion-icon.png';

function doGet() {
  // An Apps Script web app renders inside a Google-owned iframe, so the <title>
  // and <link rel=icon> inside Index.html are IGNORED for the browser tab.
  // Only setTitle / setFaviconUrl here control the tab.
  const out = HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Cushion')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .addMetaTag('apple-mobile-web-app-capable', 'yes')
    .addMetaTag('mobile-web-app-capable', 'yes');
  if (FAVICON_URL.slice(0, 4) === 'http') out.setFaviconUrl(FAVICON_URL);
  return out;
}

// ---- Read ----

function getData() {
  const rows = sheet_().getDataRange().getValues();
  rows.shift(); // header
  const out = [];
  rows.forEach(r => {
    if (!r[COL.DATE - 1] || !(Number(r[COL.AMOUNT - 1]) > 0)) return;  // skip blanks/non-txn
    const d = r[COL.DATE - 1];
    out.push({
      id: String(r[COL.MSGID - 1] || ''),   // key for write-back
      date: d instanceof Date ? d.toISOString() : String(d),
      amount: Number(r[COL.AMOUNT - 1]) || 0,
      merchant: String(r[COL.MERCHANT - 1] || ''),
      bank: String(r[COL.BANK - 1] || ''),
      card: String(r[COL.CARD - 1] || ''),
      account: String(r[COL.ACCOUNT - 1] || ''),
      type: type_({ type: r[COL.TYPE - 1] }),
      category: CATEGORIES.indexOf(r[COL.CATEGORY - 1]) !== -1 ? r[COL.CATEGORY - 1] : 'Other',
      istDay: d instanceof Date ? Utilities.formatDate(d, IST, 'yyyy-MM-dd') : String(d).slice(0, 10),
    });
  });
  // Fund transfers (ledger).
  const fund = fundSheet_().getDataRange().getValues();
  fund.shift(); // header
  const transfers = [];
  fund.forEach((r, i) => {
    if (!(Number(r[1]) > 0)) return;
    const w = r[0];
    transfers.push({
      row: i + 2,   // 1-based sheet row (header is row 1)
      when: w instanceof Date ? w.toISOString() : String(w),
      amount: Number(r[1]) || 0,
      note: String(r[2] || ''),
    });
  });

  // Reconciliation math (all-time cumulative).
  // spent   = all debits.
  // credits = ALL money into the card — bill payments AND refunds/reversals both
  //           reduce what you still owe, so both subtract.
  // transferred = cash you logged as moved into the fund.
  let spent = 0, credits = 0;
  out.forEach(r => { if (r.type === 'credit') credits += r.amount; else spent += r.amount; });
  const transferred = transfers.reduce((a, t) => a + t.amount, 0);
  const stillToSetAside = spent - credits - transferred;

  const summary = {
    spent: spent, credits: credits, transferred: transferred,
    stillToSetAside: stillToSetAside, txnCount: out.length,
  };

  return { rows: out, categories: CATEGORIES, transfers: transfers, summary: summary };
}

// ---- Write-back (called from the web app via google.script.run) ----

// Find the 1-based sheet row for a given MsgId. Returns -1 if not found.
function rowForId_(sheet, id) {
  const ids = sheet.getRange(1, COL.MSGID, sheet.getLastRow(), 1).getValues().flat();
  const idx = ids.indexOf(id);       // 0-based within column incl. header
  return idx === -1 ? -1 : idx + 1;  // convert to 1-based sheet row
}

/** Edit an existing transaction. Only the passed fields are changed. */
function updateTxn(p) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const sheet = sheet_();
    const row = rowForId_(sheet, p.id);
    if (row === -1) throw new Error('Transaction not found: ' + p.id);
    if ('amount' in p)   sheet.getRange(row, COL.AMOUNT).setValue(Number(p.amount) || 0);
    if ('merchant' in p) sheet.getRange(row, COL.MERCHANT).setValue(String(p.merchant));
    if ('type' in p)     sheet.getRange(row, COL.TYPE).setValue(type_({ type: p.type }));
    if ('category' in p) sheet.getRange(row, COL.CATEGORY).setValue(
      CATEGORIES.indexOf(p.category) !== -1 ? p.category : 'Other');
    return getData();   // return fresh data so the app refreshes
  } finally { lock.releaseLock(); }
}

/** Delete a transaction row by MsgId. */
function deleteTxn(id) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const sheet = sheet_();
    const row = rowForId_(sheet, id);
    if (row === -1) throw new Error('Transaction not found: ' + id);
    sheet.deleteRow(row);
    return getData();
  } finally { lock.releaseLock(); }
}

/** Add a manual transaction (cash spend, or something no email covered). */
function addTxn(p) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const sheet = sheet_();
    const account = Session.getActiveUser().getEmail();
    const id = 'manual-' + Utilities.getUuid();
    // Date: 'yyyy-MM-dd' from the app, parsed as IST noon so the istDay is stable.
    const date = p.date ? new Date(p.date + 'T12:00:00+05:30') : new Date();
    sheet.appendRow([date, Number(p.amount) || 0, String(p.merchant || ''),
      String(p.bank || ''), String(p.card || ''), id, account, '(manual)',
      type_({ type: p.type }), CATEGORIES.indexOf(p.category) !== -1 ? p.category : 'Other']);
    return getData();
  } finally { lock.releaseLock(); }
}

/** Log a transfer of money into the sinking fund. */
function addTransfer(p) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    if (!(Number(p.amount) > 0)) throw new Error('Transfer amount must be positive.');
    fundSheet_().appendRow([new Date(), Number(p.amount), String(p.note || '')]);
    return getData();
  } finally { lock.releaseLock(); }
}

/** Delete a logged transfer by its 1-based sheet row (from getData().transfers[].row). */
function deleteTransfer(row) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const sheet = fundSheet_();
    row = Number(row);
    if (!(row >= 2) || row > sheet.getLastRow()) throw new Error('Bad transfer row: ' + row);
    sheet.deleteRow(row);
    return getData();
  } finally { lock.releaseLock(); }
}

/**
 * One-time: install the daily midnight-IST trigger.
 * (Or set it manually: Project Settings -> Time zone -> India Standard Time,
 * then Triggers -> add pullSpend, time-driven, day timer, 12am-1am.)
 */
function installDailyTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'pullSpend')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('pullSpend')
    .timeBased().atHour(0).everyDays(1).inTimezone(IST).create();
  Logger.log('Daily pullSpend trigger installed for 00:00 ' + IST + '.');
}
