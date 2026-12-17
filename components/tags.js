// Tags: one optional label per record (EXPENSE.TAG) and per recurring item
// (RECURRING.TAG, copied to the records it makes). A tag groups records across
// categories, e.g. every cost of a car — fuel stays "เดินทาง", the insurance
// stays "ประกัน", both carry the tag "รถ".
//
// Typed as "@name" in the note (bot and web: "-1500 น้ำมัน @รถ"); the first
// valid @name is the tag and is removed from the stored note. "#" stays for
// categories. A name is 1-20 letters / digits / _ / - (any language), stored
// lower-case.

const { executeQuery } = require("./db");
const { describe } = require("./categories");

const TAG_MAX = 20;
const TAG_MAX_BYTES = 60; // EXPENSE.TAG / RECURRING.TAG are VARCHAR2(60 BYTE)
const TAG_RE = /^[\p{L}\p{M}\p{N}_-]+$/u;

// "@รถ" / "รถ" / " Car " -> "รถ" / "car"; null for none; undefined if invalid
function cleanTag(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim().replace(/^@/, "").toLowerCase();
  if (!t) return null;
  if ([...t].length > TAG_MAX || Buffer.byteLength(t, "utf8") > TAG_MAX_BYTES || !TAG_RE.test(t)) return undefined;
  return t;
}

// Field 'tag' of a body: { tag } (null = none) or { error }; absent -> {}
function readTag(body) {
  if (!body || body.tag === undefined) return {};
  const tag = cleanTag(body.tag);
  if (tag === undefined) return { error: `Field 'tag' must be 1-${TAG_MAX} letters or digits (no spaces).` };
  return { tag };
}

// "น้ำมัน @รถ" -> { note: "น้ำมัน", tag: "รถ" }. Only the first valid @name is
// taken; anything else stays in the note. A note that was only the tag
// becomes the tag's name.
function extractAtTag(note) {
  let tag = null;
  const cleaned = String(note || "").replace(/(^|\s)@(\S+)/g, (m, sp, name) => {
    if (tag) return m;
    const t = cleanTag(name);
    if (!t) return m;
    tag = t;
    return sp;
  });
  const rest = cleaned.replace(/\s+/g, " ").trim();
  return { note: rest || tag || "", tag };
}

const CAT_EXPR = "NVL(category, CASE WHEN exvalue > 0 THEN 'other_income' ELSE 'other_expense' END)";
const SUMS = `count(*), NVL(sum(CASE WHEN exvalue < 0 THEN exvalue END), 0), NVL(sum(CASE WHEN exvalue > 0 THEN exvalue END), 0),
  TO_CHAR(min(fulldate), 'YYYY-MM-DD'), TO_CHAR(max(fulldate), 'YYYY-MM-DD')`;
const totals = ([count, expense, income, first, last]) => ({ count, expense, income, first, last });

// Tags of a wallet, most recently used first: [{ tag, count, expense,
// income, first, last }]. Tags only a recurring item has yet are listed with
// count 0, after the others.
async function listTags(connection, uname, walletId) {
  const r = await executeQuery(
    connection,
    `SELECT tag, ${SUMS} FROM expense
      WHERE uname = :uname AND wallet_id = :wallet_id AND tag IS NOT NULL
      GROUP BY tag ORDER BY max(fulldate) DESC, tag`,
    { uname, wallet_id: walletId }
  );
  const out = r.rows.map(([tag, ...rest]) => ({ tag, ...totals(rest) }));
  const seen = new Set(out.map((x) => x.tag));
  const rec = await executeQuery(
    connection,
    "SELECT DISTINCT tag FROM recurring WHERE uname = :uname AND wallet_id = :wallet_id AND tag IS NOT NULL ORDER BY tag",
    { uname, wallet_id: walletId }
  );
  for (const [tag] of rec.rows) if (!seen.has(tag)) out.push({ tag, count: 0, expense: 0, income: 0, first: null, last: null });
  return out;
}

// One tag: totals, this month (`month` YYYY-MM), per month (newest first) and
// per category (biggest spending first; income after).
async function tagSummary(connection, uname, walletId, tag, month) {
  const binds = { uname, wallet_id: walletId, tag };
  const where = "uname = :uname AND wallet_id = :wallet_id AND tag = :tag";
  const all = await executeQuery(connection, `SELECT ${SUMS} FROM expense WHERE ${where}`, binds);
  const byMonth = await executeQuery(
    connection,
    `SELECT TO_CHAR(fulldate, 'YYYY-MM'), ${SUMS} FROM expense WHERE ${where}
      GROUP BY TO_CHAR(fulldate, 'YYYY-MM') ORDER BY 1 DESC`,
    binds
  );
  const byCat = await executeQuery(
    connection,
    `SELECT ${CAT_EXPR}, sign(exvalue), count(*), sum(exvalue) FROM expense WHERE ${where}
      GROUP BY ${CAT_EXPR}, sign(exvalue) ORDER BY sign(exvalue), abs(sum(exvalue)) DESC`,
    binds
  );
  const months = byMonth.rows.map(([m, ...rest]) => ({ month: m, ...totals(rest) }));
  const cur = months.find((x) => x.month === month);
  return {
    tag,
    ...totals(all.rows[0]),
    month: { month, count: cur ? cur.count : 0, expense: cur ? cur.expense : 0, income: cur ? cur.income : 0 },
    by_month: months.map(({ month: m, count, expense, income }) => ({ month: m, count, expense, income })),
    by_category: byCat.rows.map(([cat, , count, total]) => ({ category: describe(cat, total), count, total })),
  };
}

module.exports = { TAG_MAX, cleanTag, readTag, extractAtTag, listTags, tagSummary };
