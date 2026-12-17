const moment = require("moment-timezone");
const oracledb = require("oracledb");
const { executeQuery } = require("./db");
const { categorize, describe, isValidFor } = require("./categories");
const { budgetAlert } = require("./budget");
const { parseAmount, isTextWithin } = require("./utilities");
const { WEB_APP_URL } = require("./help");
const { push, fmtMoney, clip } = require("./monthlySummary");
const { quotaOk } = require("./notify");
const { readTag, extractAtTag } = require("./tags");

// Recurring records (RECURRING, migration 011): rent, internet, salary...
// Set in the web app (/api/me-recurring); listed by the bot ("ประจำ").
// Every day at 07:00 Thai time the cron (POST /api/recurring {action:"run"})
// records every item that is due today or earlier this month, once per month
// (RECURRING.last_month), dated on its day at 07:00 wallet time. Records it
// makes carry EXPENSE.recurring_id. Items with notify = 1 are listed in one
// LINE message per user, with a button to undo each record.
//
// Days are the wallet's own calendar. Day 29..31 in a shorter month = its
// last day. A missed run (server down) is caught up on the next day of the
// same month; the daily run never back-fills months.
//
// Start and end (migration 012, both optional, YYYY-MM-DD): the first record
// is the first due day on or after start_date; no record after end_date. Due
// days between start_date and today can be recorded once, when the item is
// added or its start moved earlier, by listing them in "backfill" (the web
// asks which ones: pastDue() / backfillPreview()). Those records are silent
// (no LINE message, no budget warning) and carry recurring_id like the rest.

const MAX_PER_WALLET = 30;
const RUN_TIME = "07:00:00";
const UNDO_DAYS = 7;
const NOTE_MAX_BYTES = 250;
const BACKFILL_MONTHS = 120; // start_date at most this far back
const LAST_DATE = "2099-12-31";

const zoneOr = (tz) => (tz && moment.tz.zone(tz) ? tz : "Asia/Bangkok");
const todayIn = (tz, now = new Date()) => moment.tz(now, zoneOr(tz)).format("YYYY-MM-DD");
const nextMonth = (ym) => moment.utc(ym + "-01").add(1, "month").format("YYYY-MM");
const daysIn = (ym) => moment.utc(ym + "-01").daysInMonth();
const dueDay = (ym, day) => Math.min(day, daysIn(ym));
const dueDate = (ym, day) => `${ym}-${String(dueDay(ym, day)).padStart(2, "0")}`;

// First month an item set (or resumed, or moved to another day) today may be
// recorded: this month when its day is still ahead, else next month.
function firstMonth(today, day) {
  const ym = today.slice(0, 7);
  return Number(today.slice(8, 10)) < dueDay(ym, day) ? ym : nextMonth(ym);
}

const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && moment.utc(s, "YYYY-MM-DD", true).isValid();
// first month whose due day is on or after `date`
function monthFrom(date, day) {
  const ym = date.slice(0, 7);
  return Number(date.slice(8, 10)) <= dueDay(ym, day) ? ym : nextMonth(ym);
}
// START_MONTH for an item set today: never before firstMonth() (the run does
// not go back), never before the chosen start.
function startMonthFor(today, day, startDate) {
  const m = firstMonth(today, day);
  if (!startDate) return m;
  const s = monthFrom(startDate, day);
  return s > m ? s : m;
}

// YYYY-MM-DD the next record would be on, ignoring pause and end.
function nextRun(item, today) {
  let ym = today.slice(0, 7);
  if (item.last_month && item.last_month >= ym) ym = nextMonth(item.last_month);
  if (item.start_month > ym) ym = item.start_month;
  return dueDate(ym, item.day_of_month);
}
// true when no record is left before end_date
const isEnded = (item, today) => !!item.end_date && nextRun(item, today) > item.end_date;

// YYYY-MM-DD of the next record, or null when paused or ended.
function nextDue(item, today) {
  if (item.paused || isEnded(item, today)) return null;
  return nextRun(item, today);
}

// Records still to come up to end_date (null when there is no end).
function remaining(item, today) {
  if (!item.end_date) return null;
  if (item.paused || isEnded(item, today)) return 0;
  let n = 0;
  for (let ym = nextRun(item, today).slice(0, 7); dueDate(ym, item.day_of_month) <= item.end_date; ym = nextMonth(ym)) n++;
  return n;
}

// Due days from start_date up to today that the daily run will not record
// (months before START_MONTH, up to end_date), oldest first, at most
// BACKFILL_MONTHS of them.
function pastDue(item, today) {
  if (!item.start_date) return [];
  const out = [];
  for (let ym = monthFrom(item.start_date, item.day_of_month); ym < item.start_month; ym = nextMonth(ym)) {
    const d = dueDate(ym, item.day_of_month);
    if (d > today || (item.end_date && d > item.end_date)) break;
    out.push(d);
  }
  return out.slice(-BACKFILL_MONTHS);
}

// Month to record today (YYYY-MM) or null.
function dueMonth(item, today) {
  if (item.paused) return null;
  const ym = today.slice(0, 7);
  if (item.start_month > ym) return null;
  if (item.last_month && item.last_month >= ym) return null;
  if (Number(today.slice(8, 10)) < dueDay(ym, item.day_of_month)) return null;
  if (item.end_date && dueDate(ym, item.day_of_month) > item.end_date) return null;
  return ym;
}

const COLS = "rec_id, exvalue, note, category, day_of_month, notify, paused, start_month, last_month, start_date, end_date, tag";
const NCOLS = COLS.split(", ").length;
function fromRow([rec_id, exvalue, note, category, day_of_month, notify, paused, start_month, last_month, start_date, end_date, tag]) {
  return {
    rec_id, exvalue, note, category, day_of_month, notify: notify === 1, paused: paused === 1, start_month, last_month,
    start_date: start_date || null, end_date: end_date || null, tag: tag || null,
  };
}
// first_date: the first record the daily run makes (or made) on its own
function publicItem(x, today) {
  return {
    id: x.rec_id, exvalue: x.exvalue, note: x.note, category: describe(x.category, x.exvalue), tag: x.tag,
    day: x.day_of_month, notify: x.notify, paused: x.paused, next_date: nextDue(x, today),
    start_date: x.start_date, end_date: x.end_date, first_date: dueDate(x.start_month, x.day_of_month),
    ended: isEnded(x, today), remaining: remaining(x, today),
  };
}

async function listItems(connection, uname, wallet) {
  const r = await executeQuery(
    connection,
    `SELECT ${COLS} FROM recurring WHERE uname = :uname AND wallet_id = :wallet_id ORDER BY day_of_month, rec_id`,
    { uname, wallet_id: wallet.wallet_id }
  );
  const today = todayIn(wallet.timezone);
  return r.rows.map(fromRow).map((x) => publicItem(x, today));
}

// One item of the user, with its wallet's id and time zone.
async function getItem(connection, uname, id) {
  const r = await executeQuery(
    connection,
    `SELECT r.${COLS.split(", ").join(", r.")}, r.wallet_id, w.timezone
       FROM recurring r JOIN wallet w ON w.uname = r.uname AND w.wallet_id = r.wallet_id
      WHERE r.uname = :uname AND r.rec_id = :id`,
    { uname, id }
  );
  if (!r.rows.length) return null;
  return { ...fromRow(r.rows[0]), wallet_id: r.rows[0][NCOLS], timezone: r.rows[0][NCOLS + 1] };
}

// Checks a create / edit body. Returns { error } or the clean fields.
// partial: only the fields present are checked (edit).
function readItem(body, partial = false) {
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has("exvalue")) {
    const v = parseAmount(body.exvalue);
    if (v === null || Math.abs(v) >= 10000000) {
      return { error: "Field 'exvalue' must be a non-zero number with at most 2 decimals and below 10,000,000 (e.g. -8000, +35,000)." };
    }
    out.exvalue = v;
  }
  if (!partial || has("note")) {
    const note = typeof body.note === "string" ? body.note.replace(/\s+/g, " ").trim() : "";
    if (!note) return { error: "Field 'note' is required." };
    if (!isTextWithin(note, NOTE_MAX_BYTES)) return { error: "Field 'note' is too long." };
    out.note = note;
  }
  if (!partial || has("day")) {
    const d = Number(body.day);
    if (!Number.isInteger(d) || d < 1 || d > 31) return { error: "Field 'day' must be a day of the month (1-31)." };
    out.day = d;
  }
  if (has("category") && body.category !== null && body.category !== "") {
    if (typeof body.category !== "string") return { error: "Field 'category' is not a valid category for this amount." };
    out.category = body.category;
  } else if (has("category")) {
    out.category = null; // let the system pick
  }
  for (const k of ["notify", "paused"]) {
    if (has(k)) {
      if (typeof body[k] !== "boolean") return { error: `Field '${k}' must be true or false.` };
      out[k] = body[k];
    }
  }
  for (const k of ["start_date", "end_date"]) {
    if (!has(k)) continue;
    if (body[k] === null || body[k] === "") out[k] = null;
    else if (!isDate(body[k]) || body[k] > LAST_DATE) return { error: `Field '${k}' must be a date (YYYY-MM-DD).` };
    else out[k] = body[k];
  }
  if (has("tag")) {
    const t = readTag(body);
    if (t.error) return t;
    out.tag = t.tag;
  }
  if (has("backfill")) {
    const b = body.backfill;
    if (!Array.isArray(b) || b.length > BACKFILL_MONTHS || !b.every(isDate)) {
      return { error: `Field 'backfill' must be a list of at most ${BACKFILL_MONTHS} dates.` };
    }
    out.backfill = [...new Set(b)].sort();
  }
  return out;
}

// start_date (when set now) at most BACKFILL_MONTHS back; end on or after start.
function checkDates(startDate, endDate, today, startChanged) {
  const oldest = moment.utc(today).subtract(BACKFILL_MONTHS, "months").format("YYYY-MM-DD");
  if (startChanged && startDate && startDate < oldest) {
    return { error: `Field 'start_date' can be at most ${BACKFILL_MONTHS} months back.` };
  }
  if (startDate && endDate && endDate < startDate) return { error: "Field 'end_date' must be on or after 'start_date'." };
  return null;
}

// Months (YYYY-MM) of [from, to] that already have a record of item `id`, and
// those with a record the user typed with the same note and amount.
async function monthsWithRecords(connection, uname, walletId, id, note, value, from, to) {
  const r = await executeQuery(
    connection,
    `SELECT TO_CHAR(fulldate, 'YYYY-MM'), MAX(CASE WHEN recurring_id = :id THEN 1 ELSE 0 END)
       FROM expense
      WHERE uname = :uname AND wallet_id = :wallet_id
        AND fulldate >= TO_DATE(:f, 'YYYY-MM') AND fulldate < ADD_MONTHS(TO_DATE(:t, 'YYYY-MM'), 1)
        AND (recurring_id = :id OR (recurring_id IS NULL AND LOWER(note) = LOWER(:note) AND exvalue = :value))
      GROUP BY TO_CHAR(fulldate, 'YYYY-MM')`,
    { id: id || -1, uname, wallet_id: walletId, f: from.slice(0, 7), t: to.slice(0, 7), note, value }
  );
  const recorded = new Set(), similar = new Set();
  for (const [ym, own] of r.rows) (own ? recorded : similar).add(ym);
  return { recorded, similar };
}

// Past due days to offer: [{ date, recorded, similar }] (recorded = already
// has a record of this item; similar = the user typed one like it that month).
async function pastDueInfo(connection, uname, walletId, item, today) {
  const dates = pastDue(item, today);
  if (!dates.length) return [];
  const m = await monthsWithRecords(connection, uname, walletId, item.rec_id, item.note, item.exvalue, dates[0], dates[dates.length - 1]);
  return dates.map((date) => ({ date, recorded: m.recorded.has(date.slice(0, 7)), similar: m.similar.has(date.slice(0, 7)) }));
}

// The dates of `want` that may be back-filled, or { error }.
async function checkBackfill(connection, uname, walletId, item, today, want) {
  if (!want || !want.length) return [];
  const info = new Map((await pastDueInfo(connection, uname, walletId, item, today)).map((x) => [x.date, x]));
  for (const d of want) {
    const x = info.get(d);
    if (!x) return { error: `Field 'backfill': ${d} is not a past due day of this item.` };
    if (x.recorded) return { error: `Field 'backfill': ${d} is already recorded.` };
  }
  return want;
}

// Silent records for the back-filled dates (07:00 wallet time). Commits.
async function addBackfill(connection, uname, walletId, item, dates) {
  const category = item.category && isValidFor(item.category, item.exvalue) ? item.category : (await categorize(connection, uname, item.note, item.exvalue)).category;
  try {
    // one round trip for up to BACKFILL_MONTHS rows
    await connection.executeMany(
      `INSERT INTO expense (uname, exvalue, fulldate, note, wallet_id, category, recurring_id, tag)
       VALUES (:uname, :exvalue, TO_DATE(:d, 'YYYY-MM-DD HH24:MI:SS'), :note, :wallet_id, :category, :rec_id, :tag)`,
      dates.map((date) => ({ uname, exvalue: item.exvalue, d: `${date} ${RUN_TIME}`, note: item.note, wallet_id: walletId, category, rec_id: item.rec_id, tag: item.tag || null })),
      { autoCommit: false }
    );
    await connection.commit();
  } catch (e) {
    try { await connection.rollback(); } catch { /* ignore */ }
    throw e;
  }
  return dates.length;
}

// Web preview for the "บันทึกย้อนหลัง" list: the item as it would be saved.
// q: { id?, day, start_date, end_date, note, exvalue }. Returns { dates } or { error }.
async function backfillPreview(connection, uname, wallet, q) {
  const today = todayIn(wallet.timezone);
  let old = null;
  if (q.id !== undefined) {
    old = await getItem(connection, uname, Number(q.id));
    if (!old) return { error: "NOT_FOUND" };
  }
  const f = readItem({ day: q.day, start_date: q.start_date || null, end_date: q.end_date || null, note: q.note, exvalue: q.exvalue });
  if (f.error) return f;
  const startChanged = !old || f.start_date !== old.start_date;
  const bad = checkDates(f.start_date, f.end_date, today, startChanged);
  if (bad) return bad;
  const item = {
    rec_id: old ? old.rec_id : null, note: f.note, exvalue: f.exvalue, day_of_month: f.day,
    start_date: f.start_date, end_date: f.end_date, start_month: startMonthFor(today, f.day, f.start_date),
  };
  return { dates: await pastDueInfo(connection, uname, old ? old.wallet_id : wallet.wallet_id, item, today), max: BACKFILL_MONTHS };
}

// The category to store: the one chosen (must fit the sign), or what the
// bot would pick for the note (#tag removed from the note).
async function pickCategory(connection, uname, note, value, chosen) {
  if (chosen) {
    if (!isValidFor(chosen, value)) return { error: "Field 'category' is not a valid category for this amount." };
    return { note, category: chosen };
  }
  const cat = await categorize(connection, uname, note, value);
  return { note: cat.note || note, category: cat.category };
}

async function createItem(connection, uname, wallet, body) {
  const f = readItem(body);
  if (f.error) return f;
  // no tag field: "@name" in the note is the tag (as for a record)
  if (f.tag === undefined) {
    const at = extractAtTag(f.note);
    f.note = at.note;
    f.tag = at.tag;
  }
  const c = await pickCategory(connection, uname, f.note, f.exvalue, f.category);
  if (c.error) return c;
  const today = todayIn(wallet.timezone);
  const bad = checkDates(f.start_date, f.end_date, today, true);
  if (bad) return bad;
  const startMonth = startMonthFor(today, f.day, f.start_date || null);
  const draft = {
    rec_id: null, note: c.note, exvalue: f.exvalue, day_of_month: f.day, start_date: f.start_date || null, tag: f.tag,
    end_date: f.end_date || null, start_month: startMonth,
  };
  const backfill = await checkBackfill(connection, uname, wallet.wallet_id, draft, today, f.backfill);
  if (backfill.error) return backfill;
  const opts = { autoCommit: false };
  // Lock the wallet row until the insert commits: two adds at the same moment
  // (separate lambdas) count one after the other and never pass the limit.
  await executeQuery(
    connection,
    "SELECT wallet_id FROM wallet WHERE uname = :uname AND wallet_id = :wallet_id FOR UPDATE",
    { uname, wallet_id: wallet.wallet_id },
    opts
  );
  const count = await executeQuery(
    connection,
    "SELECT COUNT(*) FROM recurring WHERE uname = :uname AND wallet_id = :wallet_id",
    { uname, wallet_id: wallet.wallet_id },
    opts
  );
  if (count.rows[0][0] >= MAX_PER_WALLET) {
    await connection.rollback();
    return { error: "LIMIT", limit: MAX_PER_WALLET };
  }
  // rec_id = MAX + 1 (prod cannot create sequences); two adds at the same
  // moment clash on the primary key, so try again once.
  const insert = () => executeQuery(
    connection,
    `INSERT INTO recurring (rec_id, uname, wallet_id, exvalue, note, category, day_of_month, notify, start_month, start_date, end_date, tag)
     VALUES ((SELECT NVL(MAX(rec_id), 0) + 1 FROM recurring), :uname, :wallet_id, :exvalue, :note, :category, :day, :notify, :start_month, :start_date, :end_date, :tag)
     RETURNING rec_id INTO :id`,
    {
      uname, wallet_id: wallet.wallet_id, exvalue: f.exvalue, note: c.note, category: c.category, day: f.day,
      notify: f.notify === false ? 0 : 1, start_month: startMonth, start_date: draft.start_date, end_date: draft.end_date, tag: f.tag,
      id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
    },
    opts
  );
  let r;
  try {
    try {
      r = await insert();
    } catch (e) {
      if (!/ORA-00001/.test(e.message)) throw e;
      r = await insert();
    }
    await connection.commit();
  } catch (e) {
    try { await connection.rollback(); } catch { /* ignore */ }
    throw e;
  }
  const item = await getItem(connection, uname, r.outBinds.id[0]);
  const backfilled = backfill.length ? await addBackfill(connection, uname, wallet.wallet_id, item, backfill) : 0;
  return { item: { ...publicItem(item, today), backfilled } };
}

// Edit any of exvalue, note, category, day, notify, paused, start_date,
// end_date (+ backfill). A new day, start or a resume starts again from
// startMonthFor(); last_month still stops a second record in a month already
// recorded.
async function updateItem(connection, uname, id, body) {
  const old = await getItem(connection, uname, id);
  if (!old) return { error: "NOT_FOUND" };
  const f = readItem(body, true);
  if (f.error) return f;
  const value = f.exvalue ?? old.exvalue;
  let note = f.note ?? old.note;
  let category = old.category;
  if (f.category !== undefined || f.note !== undefined || (f.exvalue !== undefined && (f.exvalue < 0) !== (old.exvalue < 0))) {
    // re-check the category when it, the note or the sign changed
    const keep = f.category !== undefined ? f.category : (isValidFor(old.category, value) ? old.category : null);
    const c = await pickCategory(connection, uname, note, value, keep);
    if (c.error) return c;
    note = c.note;
    category = c.category;
  }
  const day = f.day ?? old.day_of_month;
  const paused = f.paused ?? old.paused;
  const today = todayIn(old.timezone);
  const startDate = f.start_date !== undefined ? f.start_date : old.start_date;
  const endDate = f.end_date !== undefined ? f.end_date : old.end_date;
  const startChanged = startDate !== old.start_date;
  const bad = checkDates(startDate, endDate, today, startChanged);
  if (bad) return bad;
  let start = old.start_month;
  if (day !== old.day_of_month || (old.paused && !paused) || startChanged) start = startMonthFor(today, day, startDate);
  const tag = f.tag !== undefined ? f.tag : old.tag;
  const draft = { ...old, note, exvalue: value, category, day_of_month: day, start_date: startDate, end_date: endDate, start_month: start, tag };
  const backfill = await checkBackfill(connection, uname, old.wallet_id, draft, today, f.backfill);
  if (backfill.error) return backfill;
  await executeQuery(
    connection,
    `UPDATE recurring SET exvalue = :exvalue, note = :note, category = :category, day_of_month = :day,
            notify = :notify, paused = :paused, start_month = :start_month, start_date = :start_date,
            end_date = :end_date, tag = :tag, updated_at = SYSDATE
      WHERE uname = :uname AND rec_id = :id`,
    {
      exvalue: value, note, category, day, notify: (f.notify ?? old.notify) ? 1 : 0, paused: paused ? 1 : 0,
      start_month: start, start_date: startDate, end_date: endDate, tag, uname, id,
    }
  );
  const item = await getItem(connection, uname, id);
  const backfilled = backfill.length ? await addBackfill(connection, uname, old.wallet_id, item, backfill) : 0;
  return { item: { ...publicItem(item, today), backfilled } };
}

async function deleteItem(connection, uname, id) {
  const r = await executeQuery(
    connection,
    "DELETE FROM recurring WHERE uname = :uname AND rec_id = :id",
    { uname, id }
  );
  return r.rowsAffected > 0;
}

// Bot "ยกเลิก" button: deletes a record the cron made (only those).
async function undoRecord(connection, uname, transId) {
  const r = await executeQuery(
    connection,
    "SELECT note, exvalue, TO_CHAR(fulldate, 'YYYY-MM-DD') FROM expense WHERE trans_id = :id AND uname = :uname AND recurring_id IS NOT NULL",
    { id: transId, uname }
  );
  if (!r.rows.length) return null;
  const d = await executeQuery(
    connection,
    "DELETE FROM expense WHERE trans_id = :id AND uname = :uname AND recurring_id IS NOT NULL",
    { id: transId, uname }
  );
  if (!d.rowsAffected) return null;
  return { id: transId, note: r.rows[0][0], exvalue: r.rows[0][1], date: r.rows[0][2] };
}

// ---------- the daily run
// 20 UTF-16 units max (LINE quick reply label), never cutting an emoji.
function labelClip(text, max = 20) {
  if (text.length <= max) return text;
  let out = "";
  for (const ch of Array.from(text)) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return out + "…";
}

function budgetLine(b) {
  return b.level === "over"
    ? `⚠️ ${b.label} เกินงบแล้ว (${b.pct}%)`
    : `⚠️ ${b.label} ใช้ไป ${b.pct}% ของงบ`;
}

// One text message for a user's records of the day (notify = 1 only).
// done: [{ trans_id, note, exvalue, wallet_name, budget }]
const UNDO_BUTTONS = 12; // LINE allows 13 quick replies; the last one opens the web
const TEXT_MAX = 4500; // LINE text limit is 5000
function runMessage(done, issuedAt = Date.now()) {
  const all = done.map((d) => `• ${clip(d.note, 60)} ${fmtMoney(d.exvalue)} (กระเป๋า ${clip(d.wallet_name || String(d.wallet_id), 30)})`);
  const warns = done.filter((d) => d.budget).map((d) => budgetLine(d.budget));
  const t = issuedAt.toString(36); // ms, as the bot's other expiring buttons
  const foot = [`กด "ยกเลิก" ได้ภายใน ${UNDO_DAYS} วัน ถ้ารายการไหนไม่ได้จ่ายจริง`];
  if (done.length > UNDO_BUTTONS) {
    foot.push(`มีปุ่มยกเลิกให้ ${UNDO_BUTTONS} รายการแรก รายการที่เหลือแก้หรือลบได้ในเว็บ`);
  }
  // whole lines only: when they do not fit, "…และอีก N รายการ" instead of a cut line
  const head = "🔁 บันทึกรายการประจำให้แล้ว";
  const fixed = [head, ...warns, "", ...foot].join("\n").length + 40;
  const lines = [];
  let used = fixed;
  for (const [i, line] of all.entries()) {
    if (used + line.length + 1 > TEXT_MAX) {
      lines.push(`…และอีก ${all.length - i} รายการ (ดูในเว็บ)`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  const items = done.slice(0, UNDO_BUTTONS).map((d) => ({
    type: "action",
    action: {
      type: "postback",
      label: labelClip(`↩️ ยกเลิก ${d.note}`),
      data: `a=recundo&id=${d.trans_id}&t=${t}`,
      displayText: clip(`ยกเลิก ${d.note} ${fmtMoney(d.exvalue)}`, 60),
    },
  }));
  items.push({ type: "action", action: { type: "uri", label: "🌐 เปิดเว็บ", uri: WEB_APP_URL } });
  return {
    type: "text",
    text: clip([head, ...lines, ...warns].join("\n"), TEXT_MAX) + "\n\n" + foot.join("\n"),
    quickReply: { items },
  };
}

// Records everything due. Returns counts (and the messages when dryRun).
async function runDue(connection, { only = null, dryRun = false, now = new Date() } = {}) {
  const out = { job: "recurring", due: 0, recorded: 0, users_told: 0, failed: 0, push_stopped: null };
  const r = await executeQuery(
    connection,
    `SELECT r.${COLS.split(", ").join(", r.")}, r.uname, r.wallet_id, w.wallet_name, w.timezone
       FROM recurring r JOIN wallet w ON w.uname = r.uname AND w.wallet_id = r.wallet_id AND w.deleted_at IS NULL
      WHERE r.paused = 0 ${only ? "AND r.uname = :only" : ""}
      ORDER BY r.uname, r.day_of_month, r.rec_id`,
    only ? { only } : {}
  );
  const tell = new Map(); // uname -> [record]
  for (const row of r.rows) {
    const x = fromRow(row);
    const [uname, walletId, walletName, tz] = row.slice(NCOLS);
    const ym = dueMonth(x, todayIn(tz, now));
    if (!ym) continue;
    out.due++;
    const date = dueDate(ym, x.day_of_month);
    // 07:00 wallet time, or now when the run is earlier than 07:00 there
    // (wallets east of Thai time): a record is never in the future
    const local = moment.tz(now, zoneOr(tz));
    const time = date === local.format("YYYY-MM-DD") && local.format("HH:mm:ss") < RUN_TIME ? local.format("HH:mm:ss") : RUN_TIME;
    const rec = { rec_id: x.rec_id, wallet_id: walletId, wallet_name: walletName, note: x.note, exvalue: x.exvalue, date };
    if (dryRun) {
      if (x.notify) tell.set(uname, [...(tell.get(uname) || []), { ...rec, trans_id: 0 }]);
      continue;
    }
    const opts = { autoCommit: false };
    try {
      // claim the month first: two runs at once never record it twice
      const claim = await executeQuery(
        connection,
        `UPDATE recurring SET last_month = :ym WHERE rec_id = :id AND paused = 0 AND (last_month IS NULL OR last_month < :ym)`,
        { ym, id: x.rec_id },
        opts
      );
      if (!claim.rowsAffected) { await connection.rollback(); out.due--; continue; }
      const category = x.category && isValidFor(x.category, x.exvalue) ? x.category : (await categorize(connection, uname, x.note, x.exvalue)).category;
      const ins = await executeQuery(
        connection,
        `INSERT INTO expense (uname, exvalue, fulldate, note, wallet_id, category, recurring_id, tag)
         VALUES (:uname, :exvalue, TO_DATE(:d, 'YYYY-MM-DD HH24:MI:SS'), :note, :wallet_id, :category, :rec_id, :tag)
         RETURNING trans_id INTO :tid`,
        {
          uname, exvalue: x.exvalue, d: `${date} ${time}`, note: x.note, wallet_id: walletId, category, rec_id: x.rec_id, tag: x.tag,
          tid: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        },
        opts
      );
      await connection.commit();
      out.recorded++;
      if (!x.notify) continue;
      const budget = await budgetAlert(connection, { uname, walletId, category, date, added: -x.exvalue });
      tell.set(uname, [...(tell.get(uname) || []), { ...rec, trans_id: ins.outBinds.tid[0], budget }]);
    } catch (e) {
      try { await connection.rollback(); } catch { /* ignore */ }
      console.error("recurring record:", e.message);
      out.failed++;
    }
  }
  if (dryRun) {
    return { ...out, messages: [...tell].map(([uname, done]) => ({ uname, message: runMessage(done) })) };
  }
  if (!tell.size) return out;
  // Records are saved either way; only the messages wait for quota.
  if (!process.env.LB_KEY) return { ...out, push_stopped: "NO_LB_KEY" };
  const ok = await quotaOk().catch((e) => { console.error("quota check:", e.message); return null; });
  if (ok === null) return { ...out, push_stopped: "QUOTA_CHECK_FAILED" };
  if (!ok) return { ...out, push_stopped: "QUOTA_90" };
  for (const [uname, done] of tell) {
    try {
      await push(uname, runMessage(done));
      out.users_told++;
    } catch (e) {
      console.error("recurring push:", e.message);
      if (e.status === 429) { out.push_stopped = "QUOTA"; break; }
    }
  }
  return out;
}

module.exports = {
  listItems, createItem, updateItem, deleteItem, undoRecord, runDue, runMessage, backfillPreview,
  firstMonth, nextDue, dueMonth, dueDate, labelClip, MAX_PER_WALLET, UNDO_DAYS,
  startMonthFor, pastDue, remaining, isEnded, BACKFILL_MONTHS,
};
