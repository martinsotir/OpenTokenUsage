# OpenCode Credits

> Reads the workspace credits left outside an OpenCode Go subscription from the OpenCode Console's
> spend policies.

## Overview

- **Auth:** the same OpenCode login the [OpenCode Go](opencode-go.md) plugin reads: the `credential`
  table (`integration_id = 'opencode-go'` or `opencode`) of each `~/.local/share/opencode/opencode*.db`,
  once the `20260805200742_import_legacy_credentials` migration has run; until then the `opencode-go`
  (or `opencode`) entry in `~/.local/share/opencode/auth.json`. OpenCode >= 2.4 signs in as
  `integration_id = "opencode"` with an OAuth `access` token, older stores use `opencode-go` with a `key`.
- **Endpoint:** `GET https://opencode.ai/console/api/policies/current-budgets` with
  `Authorization: Bearer <key>` and, when the credential carries one, `x-org-id: <workspace>`.
  The credential's own `metadata.server` is used as the Console base when it is an opencode.ai URL.
  OpenCode's own `UsageLimits` (its `/api/experimental/usage/limits`) reads the same endpoint.
- **Provider ID:** `opencode-credits`
- **Usage scope:** the OpenCode Console workspace the login belongs to

## Meters

| Line | Response field | Period |
|---|---|---|
| Credits | `limitDollars` / `spentDollars` of the workspace-wide policy | `period` (`day`/`week`/`month`/`year`) |
| Left | `limitDollars - spentDollars` | — |

The workspace-wide policy (`coverage: "all"`) is the credit balance; a policy that only covers some
models or vendors is read as a plain budget when there is no workspace-wide one. The remaining
dollars turn red at zero. With no policy at all (nothing to spend credits on) the card shows `—`.

The Go `Extra usage` top-up is not exposed by any public endpoint and is not read.

## Errors

- No login in the databases or `auth.json` → "OpenCode not detected. Log in with OpenCode first."
  (a token set only via env/config is not read)
- `auth.json` or a database present but unreadable/invalid → error (not skipped)
- `401` → key rejected, log in again
- Other non-2xx → HTTP error
- A body that isn't a list, or a policy without `limitDollars`/`spentDollars` → "Could not parse usage data"

## WSL

Same as [OpenCode Go](opencode-go.md): a login inside a running WSL distro shows as its own
`OpenCode Credits · WSL` card when it's a different account than the ones already shown.
