# Codex

Codex reads a PassControl profile that sends its model calls to the local sidecar. The sidecar
signs each call with the agent's passport, and the gateway adds the real OpenAI key server-side.
Codex speaks only OpenAI's Responses API, so the profile always uses the OpenAI route.

## Set it up

```bash
passcontrol configure codex            # preview the profile
passcontrol configure codex --write    # write ~/.codex/passcontrol.config.toml
passcontrol sidecar                    # start it first
codex --profile passcontrol            # plain `codex` still goes straight to OpenAI
```

Codex's own `config.toml` is not touched. PassControl does not inspect Codex login files.
It reminds you that plain `codex`, without `--profile passcontrol`, may keep using any
key Codex has stored; `codex logout` removes that key.

The agent's OpenAI scope must allow the model Codex uses (`-m`, or `model` in Codex's config). To
undo, run `passcontrol configure codex --remove`.

## On a ChatGPT plan

Codex signed in with a ChatGPT plan talks to OpenAI directly, and PassControl stays out of that
path. The agent's stops and tool rules still reach the session, through three Codex hooks:

```bash
passcontrol configure codex --subscription            # preview
passcontrol configure codex --subscription --write    # adds three hooks to ~/.codex/hooks.json
passcontrol sidecar                                    # start it before Codex
```

Then open Codex, type `/hooks`, and trust PassControl's three hooks. Codex skips a hook nobody has
trusted, without saying so. Set up before the third hook existed? Re-run the `--write` line and trust
the new one; the two you trusted stay trusted.

- A suspended agent, or the kill switch, blocks prompts and refuses tools once the cached
  state refreshes. With the sidecar running and gateway reachable, allow about 15 seconds
  for a subscription stop to reach the hooks. Gateway calls are refused at once.
- The agent's tool rules refuse what they deny. An "ask the owner" rule waits for the owner's answer.
- With the injection guard on, the tool output Codex hands its PostToolUse hook is checked on this
  machine. Some built-in or hosted tools may not hand theirs to the hook, and those are not checked.
  That hook never blocks a tool or changes its output. In hold mode a strong finding puts the agent's next commands and
  file edits to the owner.

`hooks.json` is shared with other tools. Setup adds or replaces only PassControl's entries, keeps a
backup the first time (`hooks.json.passcontrol-backup`), and
`passcontrol configure codex --subscription --remove` takes out only PassControl's entries.

What it cannot do:

- **Codex has no strict hook mode.** If the sidecar is not running, or a hook fails, Codex goes
  ahead. A missing sidecar shows a warning.
- **Only some tool rules apply.** Command rules (Bash) and MCP tool rules work. Path rules (Read,
  Write, Edit) and domain rules (WebFetch) name Claude Code's tools, which Codex does not have, so
  they do not apply here. Command matching recognizes Bash quote removal, redirections and Git global
  options. Every decoded word whose basename is `git` starts a candidate, covering
  wrapper prefixes (including `env`, `command`, `exec`, `nohup`, `time`, `nice`, `sudo`,
  `timeout` and `stdbuf`), assignments in any order, and absolute or relative Git paths.
  This deliberately also matches harmless arguments such as `echo git push` and
  `man git push`; a quoted literal `"git push"` stays one word. Shell expansions are
  never executed. Git or shell aliases, functions, script contents and strings passed
  to `eval` or `sh -c` are not resolved and can still evade command rules. These rules
  cannot contain an adversarial local agent.
- **An "ask" rule cannot ask in Codex, so it refuses instead.**
- **No per-session stop.** Codex's calls are not shown on the agent's page, and a single Codex
  session cannot be stopped from the dashboard. Suspend the agent instead.

## Give it an agent of its own

```bash
passcontrol configure codex --dedicated --write
passcontrol sidecar --profile codex     # serves port 8791
```

This creates the agent "Codex @ <host>" once, scoped to `gpt-*`, and keeps its passport in a
private profile on this machine. With Claude Code set up the same way, `passcontrol sidecar
--profiles claude-code,codex` runs both from one terminal. Each then has its own budget, receipts
and kill switch.

## Sessions

Codex declares its session and thread on each call. On PassControl Cloud only, `passcontrol sessions` lists them, and the
policy keys `subagent_session_cap_cents` and `session_alert_cents` work as they do for
[Claude Code](./claude-code.md#sessions-and-sub-agents). They are declared by the client, so they are
guard rails, not a security boundary.
