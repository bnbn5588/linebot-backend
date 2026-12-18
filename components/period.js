const moment = require("moment-timezone");
const { executeQuery } = require("./db");
const { describe } = require("./categories");
const { CAT_EXPR } = require("./monthlySummary");
const { getBudgets } = require("./budget");

// Bot commands "วันนี้" / "เมื่อวาน" / "เดือนนี้" (today / yesterday / month):
// totals of the current wallet for that period, in the wallet's own time zone
// (records are stored in wallet time). Reply message, so no push quota.
//   day:   income, expense, count, top categories, the newest 5 records
//   month: the same (top 5 categories) plus budgets and last month's
//          expense up to the same day ("1–5 Nov" vs "1–5 Dec")
const PERIODS = ["today", "yesterday", "month"];
const TOP_DAY = 3, TOP_MONTH = 5, RECENT = 5;

const zoneOr = (tz) => (tz && moment.tz.zone(tz) ? tz : "Asia/Bangkok");
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function range(period, wallet, now = new Date()) {
  const t = moment.tz(now, zoneOr(wallet.timezone));
  const fmt = (m) => m.format("YYYY-MM-DD");
  if (period === "month") {
    const start = t.clone().startOf("month");
    const end = t.clone().startOf("day").add(1, "day"); // up to today
    // last month, same days (Mar 31 -> Feb 1..28/29)
    const pStart = start.clone().subtract(1, "month");
    const pEnd = moment.min(pStart.clone().add(t.date(), "days"), start.clone());
    return { start: fmt(start), end: fmt(end), day: t.date(), month: t.format("YYYY-MM"), prev: { start: fmt(pStart), end: fmt(pEnd) } };
  }
  const d = period === "yesterday" ? t.clone().subtract(1, "day") : t.clone();
  return { start: fmt(d), end: fmt(d.clone().add(1, "day")) };
}

const IN = "e.fulldate >= TO_DATE(:s, 'YYYY-MM-DD') AND e.fulldate < TO_DATE(:e, 'YYYY-MM-DD')";

async function periodSummary(connection, uname, wallet, period, now = new Date()) {
  const r = range(period, wallet, now);
  const b = { uname, w: wallet.wallet_id, s: r.start, e: r.end };
  const WHERE = `e.uname = :uname AND e.wallet_id = :w AND ${IN}`;
  const [income, expense, count] = (await executeQuery(connection,
    `SELECT NVL(sum(CASE WHEN e.exvalue > 0 THEN e.exvalue END), 0),
            NVL(sum(CASE WHEN e.exvalue < 0 THEN e.exvalue END), 0), count(*)
       FROM expense e WHERE ${WHERE}`, b)).rows[0];
  const cat = CAT_EXPR.replace(/\b(category|exvalue)\b/g, "e.$1");
  const top = (await executeQuery(connection,
    `SELECT ${cat}, sum(e.exvalue) FROM expense e WHERE ${WHERE} AND e.exvalue < 0
      GROUP BY ${cat} ORDER BY sum(e.exvalue), 1 FETCH FIRST ${period === "month" ? TOP_MONTH : TOP_DAY} ROWS ONLY`, b)).rows
    .map(([k, total]) => { const d = describe(k, -1); return { key: d.key, icon: d.icon, label: d.label, total: round2(total) }; });
  const out = {
    wallet: { wallet_id: wallet.wallet_id, wallet_name: wallet.wallet_name, timezone: wallet.timezone },
    period, start: r.start, end: r.end,
    income: round2(income), expense: round2(expense), balance: round2(income + expense), count, top,
  };
  if (period === "month") {
    const [prev] = (await executeQuery(connection,
      `SELECT NVL(sum(e.exvalue), 0) FROM expense e WHERE e.uname = :uname AND e.wallet_id = :w AND e.exvalue < 0 AND ${IN}`,
      { uname, w: wallet.wallet_id, s: r.prev.start, e: r.prev.end })).rows[0];
    out.day = r.day;
    out.prev = { start: r.prev.start, end: r.prev.end, expense: round2(prev) };
    out.budgets = (await getBudgets(connection, uname, wallet.wallet_id, r.month))
      .map(({ key, icon, label, amount, spent, pct }) => ({ key, icon, label, amount, spent, pct }));
  }
  out.recent = (await executeQuery(connection,
    `SELECT e.note, e.exvalue, TO_CHAR(e.fulldate, 'HH24:MI'), TO_CHAR(e.fulldate, 'YYYY-MM-DD') FROM expense e WHERE ${WHERE}
      ORDER BY e.fulldate DESC, e.trans_id DESC FETCH FIRST ${RECENT} ROWS ONLY`, b)).rows
    .map(([note, exvalue, time, date]) => ({ note, exvalue, time, date }));
  return out;
}

module.exports = { periodSummary, range, PERIODS };
