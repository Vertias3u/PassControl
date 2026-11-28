# PassControl MCP server

`passcontrol mcp` starts a local stdio MCP server with `chat`, `list_models` and `budget`.
It reads the same environment, nearest `.passcontrol`, and global
`~/.config/passcontrol/config` sources as the rest of the CLI. MCP client setup requires a
passport in the global profile so clients can launch from any working directory without
embedding a secret:

On Windows, run these shell commands in PowerShell. Replace placeholders before running.

```sh
passcontrol passport import --global --gateway https://YOUR-PASSCONTROL-HOST --id PUBLIC_PASSPORT_ID
# paste the one-time secret at the hidden prompt
```

The import command contains public values only. The CLI proves the Ed25519 secret matches the
ID, writes it to Keychain, Secret Service, or DPAPI, verifies readback, and atomically updates the
global profile. Existing global Passports require `--replace`; project and shell overrides are
reported because they shadow the global profile.

The client receives neither the provider key nor the short-lived work visa. The
server signs locally and obtains the visa from the gateway and sends every model call through the configured
PassControl gateway.

## Claude Desktop

Preview or merge the entry into Claude Desktop's real per-OS config path:

```sh
passcontrol env claude-desktop
passcontrol configure claude-desktop --write
```

## Cursor

Preview or merge `mcpServers.passcontrol` into `~/.cursor/mcp.json`:

```sh
passcontrol env cursor
passcontrol configure cursor --write
```

## Claude Code

`passcontrol configure claude-code --write` routes Claude Code's model calls through
the sidecar with env settings and a `PreToolUse` hook. To add the separate MCP tools,
use Claude Code's own user-scoped command:

```sh
claude mcp add --scope user passcontrol -- passcontrol mcp
```

Desktop/Cursor entries use absolute Node and `bin/passcontrol.mjs` paths because GUI clients
may not inherit shell `PATH`. Existing `mcpServers` entries are preserved, an existing file is
backed up to `.bak`, and a different PassControl entry requires `--force`. No generated client
config contains a passport secret or provider key.


`chat` sends a bearer visa, without a sender proof. Required sender-proof mode
therefore refuses it; use off/observe for this client. `list_models` reads model patterns
from the visa scope, not a live upstream model catalog; a wildcard is not a callable model.
`budget` reads the agent's own limits from the gateway (`GET /api/v1/self`): what is used,
what is left, when a daily or monthly limit resets, and when the first limit runs out at the
current rate. It spends nothing and writes no log
row; like `chat`, it sends a bearer visa, so required sender-proof mode refuses it.
Provider support follows [`cli/mcp/gateway.mjs`](./gateway.mjs) and
`OPENAI_SHAPE_PROVIDERS` in [`cli/config.mjs`](../config.mjs); xAI is Responses-only
and cannot use the MCP chat adapter.
The global profile can use the CLI OS credential store (`passcontrol key status`) rather
than containing the Passport secret. Custody declarations do not prove storage.
