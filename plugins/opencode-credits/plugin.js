(function () {
  const PROVIDER_ID = "opencode-credits";
  const DATA_DIR = "~/.local/share/opencode";
  const AUTH_PATH = DATA_DIR + "/auth.json";
  // OpenCode 2 moves logins out of auth.json into each channel database's `credential` table
  // (opencode.db, opencode-next.db, ...) once this migration has run. OpenCode 1 creates the table
  // too but keeps using auth.json (upstream #1323, #1365); same rule as the opencode-go plugin.
  const CREDENTIALS_IMPORTED_SQL =
    "SELECT 1 AS imported FROM migration WHERE id = '20260805200742_import_legacy_credentials' LIMIT 1";
  // OpenCode >= 2.4 signs in to the Console as integration_id = "opencode" with an OAuth access
  // token; older stores and API-key logins use "opencode-go" with `key`. The credential metadata
  // carries the workspace and the Console URL, as OpenCode's own UsageLimits reads them.
  const LOGIN_SQL =
    "SELECT COALESCE(json_extract(value, '$.key'), json_extract(value, '$.access')) AS key, " +
    "json_extract(value, '$.metadata.orgID') AS orgID, " +
    "json_extract(value, '$.metadata.server') AS server FROM credential " +
    "WHERE integration_id IN ('opencode-go', 'opencode') AND (active IS NULL OR active = 1) " +
    "ORDER BY active DESC, time_updated DESC, id DESC LIMIT 1";
  // The credits left outside an OpenCode Go subscription come from two Console endpoints:
  // the prepaid balance (billing) and the spend policy that caps it (budgets). OpenCode's own
  // UsageLimits reads the second one.
  const CONSOLE_URL = "https://opencode.ai/console";
  const BALANCE_PATH = "/api/billing/status";
  const BUDGETS_PATH = "/api/policies/current-budgets";
  // The Console reports money in microcents: millionths of a cent, eight decimals under a dollar.
  const MICROCENTS = 100000000;
  const NOT_DETECTED = "OpenCode not detected. Log in with OpenCode first.";
  const PARSE_FAILED = "Could not parse usage data.";
  const DAY_MS = 24 * 60 * 60 * 1000;
  const PERIODS = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS, year: 365 * DAY_MS };
  const NO_CREDITS = "\u2014";

  function queryRows(ctx, path, sql) {
    const rows = ctx.util.tryParseJson(ctx.host.sqlite.query(path, sql));
    return Array.isArray(rows) ? rows : [];
  }

  function unreadableError(file) {
    return "Couldn't read OpenCode's " + file + ". Check its file permissions or log into OpenCode again.";
  }

  function number(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  function money(value) {
    return (value < 0 ? "-$" : "$") + Math.abs(value).toFixed(2);
  }

  function readLogin(row) {
    const raw = row && typeof row.key === "string" ? row.key : row && typeof row.access === "string" ? row.access : "";
    const key = raw.trim();
    if (!key) return null;
    return {
      key: key,
      orgID: row.orgID && typeof row.orgID === "string" ? row.orgID.trim() : null,
      server: row.server && typeof row.server === "string" ? row.server.trim() : null,
    };
  }

  // OpenCode 2's login; null once a database holds the logins but nobody is signed in (a logout
  // there, which auth.json must not revive); undefined when no database took the logins over yet.
  function loadDatabaseLogin(ctx) {
    let names;
    try {
      names = ctx.host.fs.exists(DATA_DIR) ? ctx.host.fs.listDir(DATA_DIR) : [];
    } catch (e) {
      ctx.host.log.error("opencode data dir list failed: " + String(e));
      throw unreadableError(DATA_DIR);
    }
    let imported = false;
    let unreadable = null;
    for (const name of names.filter((n) => n.startsWith("opencode") && n.endsWith(".db"))) {
      const path = DATA_DIR + "/" + name;
      try {
        if (queryRows(ctx, path, CREDENTIALS_IMPORTED_SQL).length === 0) continue;
        const login = readLogin(queryRows(ctx, path, LOGIN_SQL)[0]);
        imported = true;
        if (login) return login;
      } catch (e) {
        // Also what a WSL copy gets while the credential table sits only in the WAL: the share
        // can't be locked, so the host reads the database without it.
        if (/no such table/i.test(String(e))) continue;
        ctx.host.log.error("opencode credential read failed (" + name + "): " + String(e));
        unreadable = unreadable || name;
      }
    }
    if (unreadable) throw unreadableError(unreadable);
    return imported ? null : undefined;
  }

  // Missing file = not signed in (null). Present but unreadable/invalid = broken storage: fail loud.
  function loadAuthLogin(ctx) {
    const databaseLogin = loadDatabaseLogin(ctx);
    if (databaseLogin !== undefined) return databaseLogin;
    if (!ctx.host.fs.exists(AUTH_PATH)) return null;

    let parsed;
    try {
      parsed = ctx.util.tryParseJson(ctx.host.fs.readText(AUTH_PATH));
    } catch (e) {
      ctx.host.log.error("opencode auth read failed: " + String(e));
      throw unreadableError("auth.json");
    }
    if (!parsed || typeof parsed !== "object") {
      ctx.host.log.error("opencode auth file is not valid json");
      throw unreadableError("auth.json");
    }
    const entry = parsed["opencode-go"] || parsed["opencode"];
    return entry && typeof entry === "object" ? readLogin(entry) : null;
  }

  // A credential's Console URL; only opencode.ai hosts are trusted with the bearer token.
  function consoleBase(server) {
    const raw = typeof server === "string" ? server.trim().replace(/\/+$/, "") : "";
    if (!/^https:\/\/([a-z0-9-]+\.)*opencode\.ai(?=[:/]|$)/i.test(raw)) return CONSOLE_URL;
    return raw.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/i, CONSOLE_URL);
  }

  function getJson(ctx, login, path) {
    let result;
    try {
      const headers = { Authorization: "Bearer " + login.key, Accept: "application/json" };
      if (login.orgID) headers["x-org-id"] = login.orgID;
      result = ctx.util.requestJson({
        method: "GET",
        url: consoleBase(login.server) + path,
        headers: headers,
        timeoutMs: 15000,
      });
    } catch (e) {
      ctx.host.log.error(path + " request failed: " + String(e));
      throw "Request failed. Check your connection.";
    }
    const status = result.resp.status;
    if (status === 401) {
      throw "OpenCode key was rejected. Log into OpenCode again.";
    }
    if (status < 200 || status >= 300) {
      ctx.host.log.error(path + " api returned: " + status);
      throw "Request failed (HTTP " + status + "). Try again later.";
    }
    return result.json;
  }

  // The workspace-wide spend policy first: per-model policies describe a slice, not the balance.
  function pickBudget(budgets) {
    for (const rule of budgets) {
      if (rule && typeof rule === "object" && rule.coverage === "all") return rule;
    }
    for (const rule of budgets) {
      if (rule && typeof rule === "object") return rule;
    }
    return null;
  }

  function probe(ctx) {
    const login = loadAuthLogin(ctx);
    if (!login) {
      throw NOT_DETECTED;
    }

    // Prepaid balance: what is left to spend. `availableMicroCents` counts pending holds, the
    // plain balance is what the Console shows when it doesn't report availability.
    const billing = getJson(ctx, login, BALANCE_PATH);
    const available = billing && typeof billing === "object" ? number(billing.availableMicroCents) : null;
    const balance = billing && typeof billing === "object" ? number(billing.balanceMicroCents) : null;
    const left = available !== null ? available : balance;
    if (left === null) {
      ctx.host.log.error("billing response missing availableMicroCents");
      throw PARSE_FAILED;
    }

    const budgets = getJson(ctx, login, BUDGETS_PATH);
    if (!Array.isArray(budgets)) {
      ctx.host.log.error("budgets response is not a list");
      throw PARSE_FAILED;
    }

    const lines = [
      ctx.line.text({
        label: "Balance",
        value: money(left / MICROCENTS),
        color: left <= 0 ? "#ef4444" : undefined,
      }),
    ];

    const rule = pickBudget(budgets);
    // No spend policy: the balance is all there is to show.
    if (!rule) return { lines: lines.concat([ctx.line.text({ label: "Left", value: NO_CREDITS })]) };

    const limit = number(rule.limitDollars);
    const spent = number(rule.spentDollars);
    if (limit === null || spent === null || limit < 0 || spent < 0) {
      ctx.host.log.error("budgets response missing limitDollars");
      throw PARSE_FAILED;
    }

    const balanceDollars = left / MICROCENTS;
    const budgetLeft = limit - spent;
    // What can really still be spent: the policy's remainder capped by the money behind it. The
    // budget line reports the complement, so a "left" display (and the taskbar strip) shows the
    // usable share of the policy instead of the paper remainder the balance would never cover.
    const usable = Math.max(0, Math.min(budgetLeft, balanceDollars));
    const percent = limit > 0 ? Math.round((usable / limit) * 100) : 0;

    lines.push(
      ctx.line.text({
        label: "Usable",
        value: money(usable) + " \u00b7 " + percent + "%",
        color: usable <= 0 ? "#ef4444" : undefined,
      }),
    );

    if (limit > 0) {
      const resetsAt = typeof rule.resetsAt === "string" ? ctx.util.toIso(rule.resetsAt) : null;
      lines.push(
        ctx.line.progress({
          label: "Budget",
          used: limit - usable,
          limit: limit,
          format: { kind: "dollars" },
          resetsAt: resetsAt,
          periodDurationMs: PERIODS[rule.period],
        }),
      );
    }
    lines.push(
      ctx.line.text({
        label: "Left",
        value: money(budgetLeft),
        color: budgetLeft <= 0 ? "#ef4444" : undefined,
      }),
    );
    return { lines: lines };
  }

  // Who is signed in, for the WSL same-account check (wsl.rs): the token itself. Local only.
  function accountKey(ctx) {
    const login = loadAuthLogin(ctx);
    return login ? login.key : null;
  }

  globalThis.__openusage_plugin = { id: PROVIDER_ID, probe, accountKey };
})();
