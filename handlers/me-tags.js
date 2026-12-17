const moment = require("moment-timezone");
const { getConnection, closeConnection } = require("../components/db");
const { resolveWallet } = require("../components/services");
const { lineAuth } = require("../components/lineAuth");
const { cleanTag, listTags, tagSummary } = require("../components/tags");

// Tags of the signed-in user's wallet (components/tags.js). Auth: LINE ID token.
//   GET /api/me-tags?wallet_id=          → { wallet_id, tags: [{ tag, count, expense, income, first, last }] }
//   GET /api/me-tags?wallet_id=&tag=รถ   → { wallet_id, summary: { tag, count, expense, income, first, last,
//                                            month: { month, count, expense, income },
//                                            by_month: [...], by_category: [{ category, count, total }] } }
module.exports = async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ status: "error", message: "Use GET." });
  return lineAuth(req, res, async (uname) => {
    let connection;
    try {
      const { wallet_id, tag } = req.query;
      const t = tag === undefined || tag === "" ? null : cleanTag(tag);
      if (t === undefined) return res.status(400).json({ status: "error", message: "Unknown 'tag'." });
      connection = await getConnection();
      const wallet = await resolveWallet(connection, uname, wallet_id === undefined ? undefined : String(wallet_id));
      if (!wallet) return res.status(404).json({ status: "error", message: "Wallet not found" });
      const data = { wallet_id: wallet.wallet_id };
      if (t) {
        const month = moment.tz(moment.tz.zone(wallet.timezone || "") ? wallet.timezone : "Asia/Bangkok").format("YYYY-MM");
        data.summary = await tagSummary(connection, uname, wallet.wallet_id, t, month);
      } else {
        data.tags = await listTags(connection, uname, wallet.wallet_id);
      }
      res.status(200).json({ status: "success", data });
    } catch (error) {
      console.error("Error in /me-tags:", error.message);
      res.status(500).json({ status: "error", message: "Internal Server Error" });
    } finally {
      await closeConnection(connection);
    }
  });
};
