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
| Budget | `limitDollars` / `spentDollars` of the workspace-wide policy | `period` (`day`/`week`/`month`/`year`) |
| Left | `limitDollars - spentDollars` | — |

Balance and Left turn red at zero. The workspace-wide policy (`coverage: "all"`) is the one that
caps the whole workspace; a policy that only covers some models or vendors is read as a plain
budget when there is no workspace-wide one. With no policy at all the card shows `—` for Left.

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
