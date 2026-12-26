import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCtx } from "../test-helpers.js";

const AUTH_PATH = "~/.local/share/opencode/auth.json";
const BALANCE_URL = "https://opencode.ai/console/api/billing/status";
const BUDGETS_URL = "https://opencode.ai/console/api/policies/current-budgets";
const DAY_MS = 24 * 60 * 60 * 1000;

const loadPlugin = async () => {
  await import("./plugin.js");
  return globalThis.__openusage_plugin;
};

function setAuth(ctx, value = "file-key") {
  ctx.host.fs.writeText(
    AUTH_PATH,
    JSON.stringify({
      "opencode-go": { type: "api", key: value },
    }),
  );
}

const DB_PATH = "~/.local/share/opencode/opencode.db";

// OpenCode channel databases by path: `imported` = OpenCode 2 moved the logins in (false = an
// OpenCode 1 database), `login` = its credential row, `error` = the query fails.
function setDatabases(ctx, databases) {
  for (const path of Object.keys(databases)) ctx.host.fs.writeText(path, "");
  ctx.host.sqlite.query.mockImplementation((path, sql) => {
    const db = databases[path];
    if (db.error) throw new Error(db.error);
    if (sql.includes("FROM migration")) {
      if (db.imported === undefined) throw new Error("no such table: migration");
      return JSON.stringify(db.imported ? [{ imported: 1 }] : []);
    }
    return JSON.stringify(db.login ? [db.login] : []);
  });
}

function setResponse(ctx, status, body) {
  ctx.host.http.request.mockReturnValue({
    status,
    headers: {},
    bodyText: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// Both Console endpoints, invented values: money is reported in microcents (1e-8 dollars).
function setConsole(ctx, billing, budgets) {
  ctx.host.http.request.mockImplementation((request) => ({
    status: 200,
    headers: {},
    bodyText: JSON.stringify(request.url.includes("/billing/") ? billing : budgets),
  }));
}

const BILLING_BODY = {
  billingMode: "prepaid",
  mode: "pay-as-you-go",
  balanceMicroCents: "3000000000",
  creditLimitMicroCents: null,
  availableMicroCents: "3000000000",
  canPurchaseCredits: true,
  canEnableAutoRecharge: true,
};

// GET /console/api/policies/current-budgets as OpenCode's own UsageLimits reads it.
const BUDGETS_BODY = [
  {
    policyID: "policy_example_1",
    ruleID: "rule_example_1",
    limitDollars: 100,
    period: "month",
    scope: "combined",
    per: "set",
    spentDollars: 20,
    modelCount: 0,
    coverage: "all",
    models: [],
    vendors: [],
    picked: false,
    shared: true,
    resetsAt: "2030-01-01T00:00:00.000Z",
  },
];

// A $100 policy with $20 spent and a $30 balance: the limit is virtual until it is prepaid, so the
// month's real total is min(100, 20 + 30) = $50 and $30 of it is left (60 %).
const BALANCE_LINE = { type: "text", label: "Balance", value: "$30.00" };
const USED_LINE = { type: "text", label: "Used", value: "$20.00" };
const LEFT_LINE = { type: "text", label: "Left", value: "$30.00 \u00b7 60%" };
const BUDGET_LINE = {
  type: "progress",
  label: "Budget",
  used: 20,
  limit: 50,
  format: { kind: "dollars" },
  resetsAt: "2030-01-01T00:00:00.000Z",
  periodDurationMs: 30 * DAY_MS,
};

describe("opencode-credits plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin;
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ships plugin metadata with links and expected line layout", () => {
    const manifest = JSON.parse(
      readFileSync("plugins/opencode-credits/plugin.json", "utf8"),
    );

    expect(manifest.id).toBe("opencode-credits");
    expect(manifest.name).toBe("OpenCode Credits");
    expect(manifest.brandColor).toBe("#000000");
    expect(manifest.links).toEqual([
      { label: "Console", url: "https://opencode.ai/console" },
      { label: "Docs", url: "https://opencode.ai/docs/console/" },
    ]);
    expect(manifest.lines).toEqual([
      { type: "text", label: "Balance", scope: "overview" },
      { type: "text", label: "Used", scope: "overview" },
      { type: "text", label: "Left", scope: "overview" },
      { type: "progress", label: "Budget", scope: "overview", primaryOrder: 1 },
    ]);
  });

  it("throws without a request when nothing of OpenCode is on the PC", async () => {
    const ctx = makeCtx();
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenCode not detected. Log in with OpenCode first.",
    );
    expect(ctx.host.http.request).not.toHaveBeenCalled();
    expect(plugin.accountKey(ctx)).toBeNull();
  });

  it("reads the prepaid balance and the Console budget with OpenCode 2.4's OAuth login", async () => {
    const ctx = makeCtx();
    setDatabases(ctx, {
      [DB_PATH]: {
        imported: true,
        login: {
          key: "oauth-access",
          orgID: "wrk_example1",
          server: "https://opencode.ai/console",
        },
      },
    });
    setConsole(ctx, BILLING_BODY, BUDGETS_BODY);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(ctx.host.http.request.mock.calls.map(([request]) => request.url)).toEqual([
      BALANCE_URL,
      BUDGETS_URL,
    ]);
    for (const [request] of ctx.host.http.request.mock.calls) {
      expect(request.method).toBe("GET");
      expect(request.headers).toMatchObject({
        Authorization: "Bearer oauth-access",
        "x-org-id": "wrk_example1",
      });
    }
    expect(plugin.accountKey(ctx)).toBe("oauth-access");

    expect(result).toEqual({
      lines: [BALANCE_LINE, USED_LINE, LEFT_LINE, BUDGET_LINE],
    });
  });

  it("asks the Console from the credential's own server", async () => {
    const ctx = makeCtx();
    setDatabases(ctx, {
      [DB_PATH]: {
        imported: true,
        login: { key: "k", orgID: "wrk_1", server: "https://console.opencode.ai/" },
      },
    });
    setConsole(ctx, BILLING_BODY, BUDGETS_BODY);

    const plugin = await loadPlugin();
    plugin.probe(ctx);

    // The old console host and an unknown host both end up on the documented Console URL.
    expect(ctx.host.http.request.mock.calls[0][0].url).toBe(BALANCE_URL);
    expect(ctx.host.http.request.mock.calls[1][0].url).toBe(BUDGETS_URL);
  });

  it("keeps reading auth.json while no database has taken the logins over", async () => {
    const ctx = makeCtx();
    setAuth(ctx, "  file-key  ");
    setDatabases(ctx, { [DB_PATH]: {} });
    setConsole(ctx, BILLING_BODY, BUDGETS_BODY);

    const plugin = await loadPlugin();
    plugin.probe(ctx);

    expect(ctx.host.http.request.mock.calls[0][0].headers.Authorization).toBe("Bearer file-key");
    expect(ctx.host.sqlite.query).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("FROM credential"),
    );
  });

  it("doesn't revive a Console logout in OpenCode 2 from the imported auth.json", async () => {
    const ctx = makeCtx();
    setAuth(ctx, "old-key");
    setDatabases(ctx, { [DB_PATH]: { imported: true } });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("OpenCode not detected");
    expect(ctx.host.http.request).not.toHaveBeenCalled();
  });

  it("turns microcents into dollars and prefers the available amount", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(
      ctx,
      { balanceMicroCents: "200000000", availableMicroCents: "125000000" },
      BUDGETS_BODY,
    );

    const plugin = await loadPlugin();
    const lines = plugin.probe(ctx).lines;

    expect(lines[0]).toEqual({ type: "text", label: "Balance", value: "$1.25" });
    // The month's real total is the $20 spent plus that $1.25 balance.
    expect(lines[1]).toEqual({ type: "text", label: "Used", value: "$20.00" });
    expect(lines[2]).toEqual({ type: "text", label: "Left", value: "$1.25 \u00b7 6%" });
    expect(lines[3]).toMatchObject({ label: "Budget", used: 20, limit: 21.25 });
  });

  it("falls back to the plain balance when availability is not reported", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, { balanceMicroCents: "420000000" }, BUDGETS_BODY);

    const plugin = await loadPlugin();
    expect(plugin.probe(ctx).lines[0]).toEqual({
      type: "text",
      label: "Balance",
      value: "$4.20",
    });
  });

  it("marks an empty balance and nothing left red", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, { balanceMicroCents: "0", availableMicroCents: "0" }, BUDGETS_BODY);

    const plugin = await loadPlugin();
    const lines = plugin.probe(ctx).lines;

    expect(lines[0]).toEqual({
      type: "text",
      label: "Balance",
      value: "$0.00",
      color: "#ef4444",
    });
    // Without balance behind it, the month is only what was already spent.
    expect(lines[2]).toEqual({
      type: "text",
      label: "Left",
      value: "$0.00 \u00b7 0%",
      color: "#ef4444",
    });
    expect(lines[3]).toMatchObject({ label: "Budget", used: 20, limit: 20 });
  });

  it("shows a dash for the budget when the workspace has no spend policy", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, BILLING_BODY, []);

    const plugin = await loadPlugin();
    expect(plugin.probe(ctx)).toEqual({
      lines: [BALANCE_LINE, { type: "text", label: "Left", value: "\u2014" }],
    });
  });

  it("reads a policy that only covers some models as a plain budget", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, BILLING_BODY, [
      { limitDollars: 10, spentDollars: 2, coverage: "models", period: "week" },
    ]);

    const plugin = await loadPlugin();
    const lines = plugin.probe(ctx).lines;

    // A $30 balance covers this $10 policy whole: the total is the policy, not the balance.
    expect(lines[2]).toEqual({ type: "text", label: "Left", value: "$8.00 \u00b7 80%" });
    expect(lines[3]).toMatchObject({
      label: "Budget",
      used: 2,
      limit: 10,
      periodDurationMs: 7 * DAY_MS,
    });
  });

  it("reads a budget spent past its limit as nothing left", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, BILLING_BODY, [
      { limitDollars: "5", spentDollars: 6, coverage: "all" },
    ]);

    const plugin = await loadPlugin();
    const lines = plugin.probe(ctx).lines;

    expect(lines).toEqual([
      BALANCE_LINE,
      { type: "text", label: "Used", value: "$6.00" },
      { type: "text", label: "Left", value: "$0.00 \u00b7 0%", color: "#ef4444" },
      {
        type: "progress",
        label: "Budget",
        used: 6,
        limit: 6,
        format: { kind: "dollars" },
      },
    ]);
  });

  it("drops the budget bar when nothing is spendable at all", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setConsole(ctx, BILLING_BODY, [
      { limitDollars: 0, spentDollars: 0, coverage: "all" },
    ]);

    const plugin = await loadPlugin();
    expect(plugin.probe(ctx).lines).toEqual([
      BALANCE_LINE,
      { type: "text", label: "Used", value: "$0.00" },
      { type: "text", label: "Left", value: "$0.00 \u00b7 0%", color: "#ef4444" },
    ]);
  });

  it("reports a rejected key on 401", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setResponse(ctx, 401, { type: "error", error: { type: "AuthError", message: "bad" } });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenCode key was rejected. Log into OpenCode again.",
    );
  });

  it("treats other non-2xx responses as HTTP failures", async () => {
    const plugin = await loadPlugin();

    const forbidden = makeCtx();
    setAuth(forbidden);
    setResponse(forbidden, 403, "<html>cloudflare</html>");
    expect(() => plugin.probe(forbidden)).toThrow(
      "Request failed (HTTP 403). Try again later.",
    );

    const serverError = makeCtx();
    setAuth(serverError);
    setResponse(serverError, 500, "");
    expect(() => plugin.probe(serverError)).toThrow(
      "Request failed (HTTP 500). Try again later.",
    );
  });

  it("reports connection failures", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    ctx.host.http.request.mockImplementation(() => {
      throw new Error("dns failure");
    });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("Request failed. Check your connection.");
  });

  it("fails loud when the billing body is malformed", async () => {
    const plugin = await loadPlugin();

    const noAmount = makeCtx();
    setAuth(noAmount);
    setConsole(noAmount, { billingMode: "prepaid" }, BUDGETS_BODY);
    expect(() => plugin.probe(noAmount)).toThrow("Could not parse usage data.");

    const boolAmount = makeCtx();
    setAuth(boolAmount);
    setConsole(boolAmount, { balanceMicroCents: true }, BUDGETS_BODY);
    expect(() => plugin.probe(boolAmount)).toThrow("Could not parse usage data.");

    const notAnObject = makeCtx();
    setAuth(notAnObject);
    setResponse(notAnObject, 200, "[1,2]");
    expect(() => plugin.probe(notAnObject)).toThrow("Could not parse usage data.");
  });

  it("fails loud when the budgets body is malformed", async () => {
    const plugin = await loadPlugin();

    const notAList = makeCtx();
    setAuth(notAList);
    setConsole(notAList, BILLING_BODY, { ok: true });
    expect(() => plugin.probe(notAList)).toThrow("Could not parse usage data.");

    const noLimit = makeCtx();
    setAuth(noLimit);
    setConsole(noLimit, BILLING_BODY, [{ spentDollars: 1 }]);
    expect(() => plugin.probe(noLimit)).toThrow("Could not parse usage data.");

    const boolSpent = makeCtx();
    setAuth(boolSpent);
    setConsole(boolSpent, BILLING_BODY, [{ limitDollars: 5, spentDollars: true }]);
    expect(() => plugin.probe(boolSpent)).toThrow("Could not parse usage data.");
  });
});
