const moment = require("moment-timezone");
const { getConnection, closeConnection } = require("../components/db");
const apiKeyMiddleware = require("../apiKeyMiddleware");
const { resolveWallet } = require("../components/services");
const { cleanTag, listTags, tagSummary } = require("../components/tags");

// POST /api/tags { uname, tag? } — API key (the bot's "แท็ก" / "แท็ก รถ").
// Current wallet of the user. No tag → { wallet, tags }; a tag →
// { wallet, summary } (components/tags.js). 404 when the user has no wallet.
module.exports = async (req, res) => {
  apiKeyMiddleware(req, res, async () => {
    if (req.method !== "POST") return res.status(405).json({ status: "error", message: "Use POST." });
    const { uname, tag } = req.body || {};
    if (typeof uname !== "string" || !uname || uname.length > 150) {
      return res.status(400).json({ status: "error", message: "'uname' is required." });
    }
    const t = tag === undefined || tag === null || tag === "" ? null : cleanTag(tag);
    if (t === undefined) return res.status(400).json({ status: "error", message: "Unknown 'tag'." });
    let connection;
    try {
      connection = await getConnection();
      const wallet = await resolveWallet(connection, uname);
      if (!wallet) return res.status(404).json({ status: "error", message: "Wallet not found" });
      const data = { wallet: { wallet_id: wallet.wallet_id, wallet_name: wallet.wallet_name } };
      if (t) {
        const month = moment.tz(moment.tz.zone(wallet.timezone || "") ? wallet.timezone : "Asia/Bangkok").format("YYYY-MM");
        data.summary = await tagSummary(connection, uname, wallet.wallet_id, t, month);
      } else {
        data.tags = await listTags(connection, uname, wallet.wallet_id);
      }
      res.status(200).json({ status: "success", data });
    } catch (error) {
      console.error("Error in /tags:", error.message);
      res.status(500).json({ status: "error", message: "Internal Server Error" });
    } finally {
      await closeConnection(connection);
    }
  });
};
