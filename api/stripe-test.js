"use strict";
const wa = require("../server/whatsapp-core.cjs");

// One read-only sandbox probe. No provider payload is returned or persisted.
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const reply = (code, status) => res.status(code).json({ status });
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return reply(405, "method_not_allowed");
  }
  try {
    const { userId, token } = await wa.authenticate(req);
    const id = req.headers["x-folder-id"];
    if (typeof id !== "string" || !/^[a-z0-9]{6,40}$/.test(id)) return reply(400, "invalid_folder");

    // The session's RLS policies apply. Select metadata only and verify the
    // returned identity independently of the PostgREST filters.
    const rows = await wa.rest("/rest/v1/pastas?user_id=eq." + encodeURIComponent(userId) +
      "&id=eq." + encodeURIComponent(id) + "&select=id,user_id,name:data->>name,profile:data->>profile", { token });
    const folder = Array.isArray(rows) && rows.length === 1 && rows[0];
    if (folder?.user_id !== userId || folder.id !== id || folder.profile !== "pj" ||
        typeof folder.name !== "string" || folder.name.trim().toUpperCase() !== "ELEVEN") {
      return reply(403, "forbidden");
    }
    // A name alone never authorizes the probe, even on a second Eleven folder.
    const target = process.env.STRIPE_TEST_TARGET;
    if (!target) return reply(503, "setup_required");
    if (target !== userId + "/" + id) return reply(403, "forbidden");
    const key = process.env.STRIPE_TEST_RESTRICTED_KEY;
    if (!key || !/^rk_test_[a-zA-Z0-9_-]+$/.test(key)) return reply(503, "setup_required");

    const response = await fetch("https://api.stripe.com/v1/balance", {
      method: "GET", headers: { Authorization: "Bearer " + key },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (response.status === 401 || response.status === 403) return reply(503, "setup_required");
    if (!response.ok) return reply(502, "unavailable");
    const data = await response.json();
    if (data?.livemode !== false || data.object !== "balance") return reply(502, "unavailable");
    return reply(200, "connected");
  } catch (error) {
    if (error instanceof wa.Failure && error.status === 401) return reply(401, "login_required");
    return reply(503, "unavailable");
  }
};
