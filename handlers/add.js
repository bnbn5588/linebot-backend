const {
  executeQuery,
  getConnection,
  closeConnection,
} = require("../components/db");
const apiKeyMiddleware = require("../apiKeyMiddleware");
const oracledb = require("oracledb");
const moment = require("moment-timezone");
const { categorize, describe } = require("../components/categories");
const { afterResponse } = require("../components/background");
const { aiFill, aiSkipReason } = require("../components/aiFill");
const { budgetAlert } = require("../components/budget");
const { extractAtTag } = require("../components/tags");
const { parseAmount, isMissing, isValidDateTime, isTextWithin, periodRange, dateRangeError } = require("../components/utilities");

// This month's spending (negative) and record count of a tag, for the reply
async function tagMonth(connection, uname, walletId, tag, ym) {
  const r = await executeQuery(
    connection,
    `SELECT count(*), NVL(sum(CASE WHEN exvalue < 0 THEN exvalue END), 0) FROM expense
      WHERE uname = :uname AND wallet_id = :wallet_id AND tag = :tag
        AND fulldate >= TO_DATE(:ym, 'YYYY-MM') AND fulldate < ADD_MONTHS(TO_DATE(:ym, 'YYYY-MM'), 1)`,
    { uname, wallet_id: Number(walletId), tag, ym }
  );
  return { count: r.rows[0][0], expense: r.rows[0][1] };
}

module.exports = async (req, res) => {
  apiKeyMiddleware(req, res, async () => {
    // Check if the request method is POST
    if (req.method !== "POST") {
      return res
        .status(405)
        .json({ error: "Method Not Allowed. Use POST instead." });
    }

    const { uname, wallet_id, exvalue, targetdate, detail } = req.body || {};

    // 'detail' is required — normalise to a trimmed string before checking
    const note = typeof detail === "string" ? detail.replace(/\s+/g, " ").trim() : "";

    // Validate required fields
    if (!uname || isMissing(wallet_id) || isMissing(exvalue) || !note) {
      console.log("Missing required fields:");
      return res.status(400).json({
        status: "error",
        message:
          "Missing required fields: 'uname', 'wallet_id', 'exvalue', or 'detail'.",
      });
    }

    // Types and sizes must fit the EXPENSE columns (UNAME 150 bytes, NOTE 250 bytes)
    if (!isTextWithin(uname, 150) || !/^\d{1,9}$/.test(String(wallet_id)) || !isTextWithin(note, 250)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid 'uname', 'wallet_id' or 'detail' (note is limited to 250 bytes).",
      });
    }

    // Validate exvalue strictly. parseFloat() alone silently accepts junk:
    // "-1,000" became -1 and "-120abc" became -120.
    const parsedValue = parseAmount(exvalue);
    if (parsedValue === null) {
      return res.status(400).json({
        status: "error",
        message:
          "Field 'exvalue' must be a non-zero number with at most 2 decimals and below 10,000,000 (e.g. -120, +1,500.50).",
      });
    }

    // Validate targetdate format: 'YYYY-MM-DD HH:MM:SS'
    if (!isValidDateTime(targetdate)) {
      return res.status(400).json({
        status: "error",
        message: "Field 'targetdate' must be in 'YYYY-MM-DD HH:MM:SS' format.",
      });
    }
    const rangeError = dateRangeError(targetdate);
    if (rangeError) return res.status(400).json({ status: "error", message: rangeError });

    let connection;
    try {
      // Establish a database connection
      connection = await getConnection();

      // The wallet must exist and not be in the trash (no orphan records)
      const w = await executeQuery(
        connection,
        "SELECT timezone FROM wallet WHERE uname = :uname AND wallet_id = :wallet_id AND deleted_at IS NULL",
        { uname, wallet_id: Number(wallet_id) }
      );
      if (!w.rows.length) {
        return res.status(404).json({ status: "error", message: "Wallet not found" });
      }

      // Pick a category (#tag > remembered > keyword > other). A recognised
      // #tag is removed from the stored note.
      // "@name" is the record's tag (components/tags.js), removed from the note
      const at = extractAtTag(note);
      const cat = await categorize(connection, uname, at.note, parsedValue);
      const storedNote = cat.note || at.note;

      const sql_insert_with_param =
        "INSERT INTO expense(UNAME,EXVALUE,FULLDATE,NOTE,WALLET_ID,CATEGORY,TAG) VALUES (:uname,:exvalue,TO_DATE(:targetdate, 'YYYY-MM-DD HH24:MI:SS'),:note,:wallet_id,:category,:tag) RETURNING trans_id INTO :id";
      const dataInsert = {
        uname,
        exvalue: parsedValue,
        targetdate,
        note: storedNote,
        wallet_id,
        category: cat.category,
        tag: at.tag,
        id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      };
      const insertResult = await executeQuery(
        connection,
        sql_insert_with_param,
        dataInsert
      );

      if (insertResult.rowsAffected > 0) {
        // Nothing found a category: ask AI after responding (components/aiFill.js)
        // ai_pending tells the bot to say so, so the user need not fix it by hand.
        let aiPending = false;
        if (cat.source === "fallback") {
          aiPending = !(await aiSkipReason(connection, storedNote, parsedValue));
          const id = insertResult.outBinds.id[0];
          if (aiPending) await afterResponse(() => aiFill({ uname, id, note: storedNote, amount: parsedValue }));
        }
        const db_datefmt = "YYYY-MM-DD";
        const db_monthfmt = "YYYY-MM";

        const sql_select_with_param1 = `SELECT TO_CHAR(fulldate,'${db_datefmt}'), sum(EXVALUE) from expense where UNAME = :uname and WALLET_ID = :wallet_id and fulldate >= TO_DATE(:d1,'YYYY-MM-DD') and fulldate < TO_DATE(:d2,'YYYY-MM-DD') group by TO_CHAR(fulldate,'${db_datefmt}')`;
        const sql_select_with_param2 = `SELECT TO_CHAR(fulldate,'${db_monthfmt}'), sum(EXVALUE) from expense where UNAME = :uname and WALLET_ID = :wallet_id and fulldate >= TO_DATE(:d1,'YYYY-MM-DD') and fulldate < TO_DATE(:d2,'YYYY-MM-DD') group by TO_CHAR(fulldate,'${db_monthfmt}')`;

        const date = targetdate.split(" ")[0];
        const yearMonth = date.slice(0, 7);

        const r1 = periodRange(date);
        const r2 = periodRange(yearMonth);
        const data_tuple1 = [uname, wallet_id, r1.start, r1.end];
        const data_tuple2 = [uname, wallet_id, r2.start, r2.end];

        // Execute the SQL query
        const records1 = await executeQuery(
          connection,
          sql_select_with_param1,
          data_tuple1
        );

        // Execute the SQL query
        const records2 = await executeQuery(
          connection,
          sql_select_with_param2,
          data_tuple2
        );

        // Crossed 80% of this category's budget, or went over it, or started
        // running ahead of the month ("fast", components/budget.js); null if not
        const tz = w.rows[0][0] && moment.tz.zone(w.rows[0][0]) ? w.rows[0][0] : "Asia/Bangkok";
        const budget = await budgetAlert(connection, {
          uname, walletId: Number(wallet_id), category: cat.category, date, added: -parsedValue,
          today: moment.tz(tz).format("YYYY-MM-DD"),
        });

        // Success response
        res.status(200).json({
          status: "success",
          data: {
            id: insertResult.outBinds.id[0],
            wallet_id: wallet_id,
            exvalue: parsedValue,
            detail: storedNote,
            category: { ...describe(cat.category, parsedValue), source: cat.source, ...(aiPending ? { ai_pending: true } : {}) },
            targetdate: date,
            tag: at.tag,
            // the record's month; current = it is this month in the wallet's time zone
            ...(at.tag ? { tag_month: { ...(await tagMonth(connection, uname, wallet_id, at.tag, yearMonth)), month: yearMonth, current: yearMonth === moment.tz(tz).format("YYYY-MM") } } : {}),
            sum_day: records1.rows[0][1],
            targetmonth: records2.rows[0][0],
            sum_month: records2.rows[0][1],
            ...(budget ? { budget } : {}),
          },
        });
      } else {
        // insertResult.rowsAffected was 0 / undefined — never leave the request hanging
        res.status(500).json({
          status: "error",
          message: "Failed to add record: no rows were inserted.",
        });
      }
    } catch (error) {
      console.error("Error in adding record:", error);
      res.status(500).json({
        status: "error",
        message: "An error occurred while adding record.",
      });
    } finally {
      // Ensure the connection is closed
      await closeConnection(connection);
    }
  });
};
