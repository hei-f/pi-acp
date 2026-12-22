# pi-acp

ACP ([Agent Client Protocol](https://agentclientprotocol.com/overview/introduction)) adapter for [`pi`](https://github.com/earendil-works/pi) coding agent (fka shitty coding agent).

`pi-acp` communicates **ACP JSON-RPC 2.0 over stdio** to an ACP client (e.g. Zed editor) and spawns `pi --mode rpc`, bridging requests/events between the two.

## Status

This is an MVP-style adapter intended to be useful today and easy to iterate on. Some ACP features may be not implemented or are not supported (see [Limitations](#limitations)). Development is centered around [Zed](https://zed.dev) editor support, other clients may have varying levels of compatibility.

Expect some minor breaking changes.

## Features

- Streams assistant output as ACP `agent_message_chunk`
- Maps pi tool execution to ACP `tool_call` / `tool_call_update`
  - Tool call locations are surfaced when available for ACP clients that support opening the referenced file/context
  - Relative file paths from pi are resolved against the session cwd before being emitted as ACP tool locations, which enables follow-along features in clients like Zed
  - For `edit`, `pi-acp` attempts to infer a 1-based line number from a unique `oldText` match in the pre-edit file snapshot and includes it in the emitted tool location when possible
  - For `edit`, `pi-acp` snapshots the file before the tool runs and emits an ACP **structured diff** (`oldText`/`newText`) on completion when possible
- Concurrent sessions keep independent pi subprocesses alive within one ACP connection
  - N open sessions keep N pi processes resident until the sessions close or the client disconnects
  - `session/close` cancels pending turns and frees only that session, preserving its history
  - Reloading the same session replaces its process and cancels its pending turns; disconnecting frees all active sessions
  - An unexpected pi process exit rejects pending prompts instead of leaving them waiting
- Failed prompts use the client's native ACP error presentation, including the provider's error reason
  - Automatic retries show each attempt's error reason when available. They can recover before the prompt fails; cancellation remains a cancellation.
  - A final failure clears queued prompts and allows a new prompt in the same session when pi is still running
  - Zed displays these failures in its styled error callout, separate from assistant output
- Session persistence
  - pi stores its own sessions in `~/.pi/agent/sessions/...`
  - `pi-acp` stores a small mapping file at `~/.pi/pi-acp/session-map.json` so `session/load` and `session/resume` can reattach to a previous pi session file
- Slash commands
  - Lists pi's prompt templates, skill commands and extension commands, and passes them to pi, which expands or runs them
  - Adds a small set of built-in commands for headless/editor usage
- Context window usage
  - Reports pi's real context occupancy (`get_session_stats` → `contextUsage`) to the client as ACP `usage_update` after each turn, on `session/new`, `session/load` and `session/resume`, and after a model switch
  - Requires a pi version whose `get_session_stats` response includes `contextUsage`; otherwise no usage is reported
  - Right after compaction pi may not have a trustworthy token count yet, so the client keeps the previous value until the next model response
  - Includes pi's cumulative session cost (`get_session_stats` → `cost`) as `cost` in USD, the currency pi prices its models in (omitted while it is zero, as in pi's footer)
- Subagent visibility (read-only) when the ACP client advertises `clientCapabilities.subagents`
  - `pi-acp` announces pi-subagents runs as ACP subagent sessions from the parent session (`subagent_update`), then routes their public content on unique child session IDs
  - Each child gets a linked delegation `session_message` pair when it is first announced: child incoming first, then parent outgoing. Both views use parent sender / child recipient IDs and cross-reference each other's `messageId`; entries in the parent session use message IDs reserved per child delegation. Without trusted transcript text the child entry starts with a neutral label, and a later visible delegation replaces that same ID without adding another parent card. If metadata explicitly hides the task, the first entry is updated to the neutral label on that same ID, and fallback or late records do not restore hidden text. A later distinct delegation gets a new pair; replay and live reads share original-ID deduplication. Non-final updates, including async tool results, defer fallback content until settlement, and fileless final results still get fallback content. Replayed history keeps its state unconfirmed: resume does not report stale running state, and only trusted live status (polled first for async runs) reports a child's current state
  - The parent outgoing message carries only a neutral label, never the child task, commands or results. Child tool calls, results, public replies and final output stay on the child session and reuse ACP tool/location translation, with transcript replay and incremental file following
  - The parent session keeps an in-place activity summary card (`tool_call` / `tool_call_update`) with running/completed/failed/cancelled/unknown counts, current tool and path, elapsed time and short failure reasons; overlapping launch batches share one card, and a later batch starts fresh
  - Privacy boundary: only child session files validated under the parent session's trusted session directory and matching parent ownership, plus validated async `status.json` files owned by the current parent session, are read. Hidden/implicit context, the default fork task preamble, internal reasoning (`thinking`/`redacted_thinking`) and redacted values are omitted; a missing launch task is used only when the child matches uniquely and the launch task is displayable, while explicitly redacted tasks are never filled from other sources and the neutral delegation entry never restores hidden task text; unavailable or truncated data is shown as `unknown`
  - Without the client capability, subagent updates are not sent and pi tool events behave as before
- Skills are loaded by pi directly and are available in ACP sessions
- (Zed) `session/new` returns startup resource info (pi version, context, skills, prompts, extensions) in `_meta.piAcp.startupInfo`; the chat startup message keeps only the `New version available` notice, and independent errors still appear as before. You can omit the startup resources from that metadata by setting `quietStartup: true` in pi settings (`~/.pi/agent/settings.json` or `<project>/.pi/settings.json`). When `quietStartup` is enabled, `pi-acp` still emits a 'New version available' message if the installed pi version is outdated, unless the update check is disabled (see [Environment variables](#environment-variables)). Automatic rule injections (`pi-rules-injection`, `pi-rules-nudge`) are hidden from live and replayed chat without changing model input.
- (Zed) Session history is supported in Zed starting with [`v0.225.0`](https://zed.dev/releases/preview/0.225.0). Session loading / history maps to pi's session files. Sessions can be resumed both in `pi` and in the ACP client.

## Prerequisites

Make sure pi is installed

```bash
npm install -g @earendil-works/pi-coding-agent
```

- Node.js 22+
- `pi` v0.99.0+ installed and available on your `PATH` (the adapter runs the `pi` executable)
- Configure `pi` separately for your model providers/API keys

## Install

### Add pi-acp to your ACP client, e.g. [Zed](https://zed.dev/docs/agents/external-agents/)

#### Using ACP Registry in Zed or other clients that support it:

In Zed launch the registry with `zed: acp registry` command and select `pi ACP` adapter from the list. This will automatically add the agent server configuration to your `settings.json` and keep it up to date:

```json
  "agent_servers": {
    "pi-acp": {
      "type": "registry",
    },
  }
```

#### Using with `npx` (no global install needed, always loads the latest version):

Add the following to your Zed `settings.json`:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "pi-acp"],
      "env": {}
    }
  }
```

#### Global install

```bash
npm install -g pi-acp
```

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "pi-acp",
      "args": [],
      "env": {}
    }
  }
```

#### From source

```bash
npm install
npm run build
```

Point your ACP client to the built `dist/index.js`:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/pi-acp/dist/index.js"],
      "env": {}
    }
  }
```

### Environment variables

- `PI_ACP_ENABLE_EMBEDDED_CONTEXT=true` advertises ACP `promptCapabilities.embeddedContext` support to the client.
  - Default: unset/any other value means `false`.
  - When disabled, compliant ACP clients should avoid sending embedded `resource` blocks. If they send them anyway, `pi-acp` still degrades gracefully by converting them into plain-text prompt context.
- `PI_ACP_THINK_HOLD_MS` (default `200`): some providers send reasoning after the answer has begun. To keep it in the same thinking block, pi-acp holds the start of the answer until no reasoning has arrived for this many milliseconds (at most 5× this long). `0` turns the hold off.
- `PI_SKIP_VERSION_CHECK=1` (any value) skips the check for a newer pi on npm that runs on every `session/new` (up to ~1 s). `PI_OFFLINE=1` (`true`/`yes`) skips it too. Both are pi's own variables and are passed on to pi, which treats them the same way.

You can add the environment variable in the Zed settings with:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/pi-acp/dist/index.js"],
      "env": {
          "PI_ACP_ENABLE_EMBEDDED_CONTEXT": "true",
      }
    }
  }
```

### Slash commands

`pi-acp` supports slash commands:

#### 1) pi commands

`pi-acp` lists the commands pi reports and sends them to pi unchanged; pi expands or runs them exactly as it does in the terminal:

- Prompt templates (`~/.pi/agent/prompts`, `<project>/.pi/prompts`, packages)
- Skill commands as `/skill:skill-name` (hidden from the list when `enableSkillCommands` is `false` in pi settings)
- Extension commands (see [Extensions](#extensions) for what they can show in the ACP client)

The startup info likewise lists the skills and prompt templates pi actually loaded, so project trust and pi settings apply. `PI_CODING_AGENT_DIR` selects the user extensions listed there.

#### 2) Built-in commands

- `/compact [instructions...]` – run pi compaction (optionally with custom instructions)
- `/autocompact on|off|toggle` – toggle automatic compaction
- `/export` – export the current session to HTML in the session `cwd`
- `/session` – show session stats (tokens/messages/cost/session file)
- `/name <name>` – set session display name
- `/queue all|one-at-a-time` – set pi queue mode (unstable feature)
- `/changelog` – print the installed pi changelog (best-effort)
- `/steering` - maps to `pi` Steering Mode, get/set
- `/follow-up` - pats to `pi` Follow-up Mode, get/set

## Mid-turn steering

pi-acp implements the pre-standard `_session/steering` extension method (see
[agent-client-protocol#1261](https://github.com/agentclientprotocol/agent-client-protocol/pull/1261))
and advertises it as `_meta.steering.supported` on `initialize`. While a turn is running, the
message is forwarded to pi's `steer` RPC command and delivered after the current tool calls finish
(`outcome: "injected"`). When idle, it starts an ordinary turn (`startedNewTurn`), or returns
`promptRequired` if the request sets `_meta.steering.idleBehavior: "promptRequired"`.

Other built-in commands:

- `/model` - not implemented (use the model selector UI in Zed)
- `/thinking` - maps to 'mode' selector in Zed
- `/clear` - not implemented (use ACP client 'new' command)

### Extensions

`pi-acp` runs pi in RPC mode, so pi loads the same extensions as in the terminal (from pi settings, `.pi/extensions` and packages) and runs their hooks, tools and commands itself. What the ACP client can show is limited to what pi's RPC mode passes on:

- **Commands** appear in the slash command menu with an optional arguments field.
- **Tools** an extension registers show as tool calls, like pi's own tools.
- **Messages** an extension sends with `display: true` appear in the chat, including ones sent at session start, except automatic `pi-rules-injection` / `pi-rules-nudge` messages, which are hidden in live and replayed chat. `ctx.ui.notify` messages and extension errors appear in the chat too.
- **Dialogs**: `ctx.ui.select` and `ctx.ui.confirm` open a permission-style prompt. `ctx.ui.input` and `ctx.ui.editor` are not supported yet and are cancelled with a message in the chat.
- **Custom UI** (`ctx.ui.custom`, e.g. an interactive picker) is terminal-only: pi's RPC mode returns nothing, so the extension sees it as cancelled. Pass arguments instead when the command accepts them, e.g. `/review uncommitted` rather than `/review`.
- **Status line, widgets, header, footer, terminal title and editor text** are ignored.
- **Runs an extension starts itself** (e.g. `pi.sendUserMessage`) stream into the chat, and prompts you send meanwhile wait for them.
- **Session switches**: after a command that starts, forks or switches sessions (`ctx.newSession`, `ctx.fork`, `ctx.switchSession`), the open thread keeps talking to the session pi moved to. Reloading the thread shows the original conversation again; the new one appears in the session history. Likewise, after `ctx.navigateTree` (moving to another branch of the conversation), the thread shows everything so far, but a reload shows only the current branch.

## Authentication (ACP Registry support)

This agent supports **Terminal Auth** for the [ACP Registry](https://agentclientprotocol.com/get-started/registry).
In Zed, this will show an **Authenticate** banner that launches pi in a terminal.
Launch pi in a terminal for interactive login/setup:

```bash
pi-acp --terminal-login
```

Your ACP client can also invoke this automatically based on the agent's advertised `authMethods`.

## Development

```bash
npm install
npm run dev        # run from src via tsx
npm run build
npm run lint
npm run test
```

Project layout:

- `src/acp/*` – ACP server + translation layer
- `src/pi-rpc/*` – pi subprocess wrapper (RPC protocol)

## Limitations

- No ACP filesystem delegation (`fs/*`) and no ACP terminal delegation (`terminal/*`). pi reads/writes and executes locally.
- MCP servers are accepted in ACP params and stored in session state, but not wired through to pi in this adapter. If you use [pi MCP adapter](https://github.com/nicobailon/pi-mcp-adapter) it will be available in the ACP client.
- Assistant streaming is currently sent as `agent_message_chunk` (no separate thought stream).
- Queue is implemented client-side and should work like pi's `one-at-a-time`
- Subagent visibility is display-only: it does not implement child cancellation, steering, retry, or model/token usage reporting. It relies on pi-subagents writing child session files and async `status.json`. `PI_SUBAGENTS_TEMP_ROOT` is resolved relative to the session cwd when not absolute. Child sessions under custom pi-subagents session directories (`defaultSessionDir`/`sessionDir`) outside the parent session's trusted session root are rejected and shown as `unknown`. Missing/unreadable or rejected paths, truncated snapshots, and status files that cannot be read are reported as `unknown`; a lost process whose status file stays `running` can remain shown as running. Clients without native subagent count rendering (e.g. Zed ACP v1) see the parent activity summary as a tool card rather than a header counter.
- ~~ACP clients don't yet suport session history, but ACP sessions from `pi-acp` can be `/resume`d in pi directly~~

## License

MIT (see [LICENSE](LICENSE)).
