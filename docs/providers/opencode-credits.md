# OpenCode Credits

> Reads the credits left outside an OpenCode Go subscription: the prepaid Console balance and the
> spend policy that caps it.

## Overview

- **Auth:** the same OpenCode login the [OpenCode Go](opencode-go.md) plugin reads: the `credential`
  table (`integration_id = 'opencode-go'` or `opencode`) of each `~/.local/share/opencode/opencode*.db`,
  once the `20260805200742_import_legacy_credentials` migration has run; until then the `opencode-go`
  (or `opencode`) entry in `~/.local/share/opencode/auth.json`. OpenCode >= 2.4 signs in as
  `integration_id = "opencode"` with an OAuth `access` token, older stores use `opencode-go` with a `key`.
- **Endpoints** (the credential's own `metadata.server` is the base when it is an opencode.ai URL,
  `https://opencode.ai/console` otherwise; `Authorization: Bearer <key>`, `x-org-id: <workspace>`
  when the credential carries one):
  - `GET /console/api/billing/status` — the prepaid balance (`availableMicroCents`, falling back to
    `balanceMicroCents`)
  - `GET /console/api/policies/current-budgets` — the spend policy, the same endpoint OpenCode's own
    `UsageLimits` (its `/api/experimental/usage/limits`) reads
- **Provider ID:** `opencode-credits`
- **Usage scope:** the OpenCode Console workspace the login belongs to

Money is reported in microcents: millionths of a cent, so dollars = microcents / 1e8.

## Meters

| Line | Response field | Period |
|---|---|---|
| Balance | `availableMicroCents` (else `balanceMicroCents`) | — |
| Usable | `min(budget remainder, balance)`, as money and % of the policy | — |
| Budget | policy `limitDollars` / `limitDollars - usable` | `period` (`day`/`week`/`month`/`year`) |
| Left | `limitDollars - spentDollars` | — |

**Usable is the number that matters:** the policy's remainder is money only as long as the prepaid
balance covers it. `min(budget remainder, balance)` is what can really still be spent — 40 % of a
$50 policy with $45 left on it but a $20 balance. Balance and Usable turn red at zero.

The budget line reports the complement (`limit - usable`, i.e. spent plus whatever the balance
would never cover) on purpose: the app's `displayMode: "left"` and the taskbar strip — which reads
the `primaryOrder` progress line — then show the usable share of the policy instead of the paper
remainder. Alert thresholds still use raw consumed usage (`spentDollars` is on the Left line).

The workspace-wide policy (`coverage: "all"`) is the one that caps the whole workspace; a policy
that only covers some models or vendors is read as a plain budget when there is no workspace-wide
one. With no policy at all the card shows `—` for Left and no budget bar.

The Go `Extra usage` top-up has no public endpoint and is not read.

## Errors

- No login in the databases or `auth.json` → "OpenCode not detected. Log in with OpenCode first."
  (a token set only via env/config is not read)
- `auth.json` or a database present but unreadable/invalid → error (not skipped)
- `401` → key rejected, log in again
- Other non-2xx → HTTP error
- A body without an amount, or without `limitDollars`/`spentDollars` in the policy →
  "Could not parse usage data"

## WSL

Same as [OpenCode Go](opencode-go.md): a login inside a running WSL distro shows as its own
`OpenCode Credits · WSL` card when it's a different account than the ones already shown.

## Privacy

Only `billing/status` and `current-budgets` are read; both are amounts, periods and flags. The
plugin logs status codes and errors only — never a response body, a token or a workspace id.
`policyID`/`ruleID` from the policy endpoint are covered by the host's log redaction.
