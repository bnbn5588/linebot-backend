const { getConnection, closeConnection } = require("../components/db");
const apiKeyMiddleware = require("../apiKeyMiddleware");
const { resolveWallet } = require("../components/services");
const { periodSummary, PERIODS } = require("../components/period");

// POST /api/period { uname, period: "today" | "yesterday" | "month" } — API key
// (the bot's "วันนี้" / "เมื่อวาน" / "เดือนนี้"). Current wallet of the user;
// see components/period.js. 404 when the user has no wallet.
module.exports = async (req, res) => {
  apiKeyMiddleware(req, res, async () => {
    if (req.method !== "POST") {
      return res.status(405).json({ status: "error", message: "Use POST." });
    }
    const { uname, period } = req.body || {};
    if (typeof uname !== "string" || !uname || uname.length > 150) {
      return res.status(400).json({ status: "error", message: "'uname' is required." });
    }
    if (!PERIODS.includes(period)) {
      return res.status(400).json({ status: "error", message: "'period' must be 'today', 'yesterday' or 'month'." });
    }
    let connection;
    try {
      connection = await getConnection();
      const wallet = await resolveWallet(connection, uname);
      if (!wallet) return res.status(404).json({ status: "error", message: "Wallet not found" });
      const data = await periodSummary(connection, uname, wallet, period);
      res.status(200).json({ status: "success", data });
    } catch (error) {
      console.error("Error in /period:", error.message);
      res.status(500).json({ status: "error", message: "Internal Server Error" });
    } finally {
      await closeConnection(connection);
    }
  });
};
