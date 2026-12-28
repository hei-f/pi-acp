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
  - Background `bash` calls (`run_in_background: true`) keep their original Bash terminal card running after launch; terminal `background-task-notification` messages update that card with the real task status, available exit code and a bounded output summary, or a readable fallback when no card matches. Duplicate notifications are ignored, malformed numeric XML references stay literal instead of aborting routing, unfinished or orphan launches are cleared at turn settlement and replay end, a pi process exit closes running cards with a failed terminal exit, long task names are bounded while task IDs, status and exit codes stay intact, and a replayed launch with no recorded result shows a closed failed card marked `未记录任务结果` instead of a guessed exit code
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
  - Each logical child gets exactly one fixed parent-side linked delegation `session_message` when it is first announced: child incoming first, then parent outgoing. Both views use parent sender / child recipient IDs and cross-reference each other's `messageId`; entries in the parent session use message IDs reserved per child delegation. Without trusted delegation text the child entry starts with a neutral label, and a later visible first delegation replaces that same ID without adding another parent card. A routine `[prompt redacted]` placeholder in progress/status/result snapshots is not treated as explicit hiding: the first child entry is filled only by a displayable public author task uniquely attributable to the child from the parent launch arguments, using the reserved ID; otherwise it stays neutral and never publishes the child's raw first prompt, snapshot task or resume revival wrapper. This also covers resume shared history, missing or redacted launch tasks and unknown launch argument shapes. Verified ordinary async parallel status rows with one positional parallel group and plain launch `tasks` can match one-to-one by position; workflow, resume, truncated, mismatched or ambiguous status shapes stay neutral. Real hidden flags, redacted launch arguments, an explicitly hidden child record or ambiguous launch matching keep the neutral label on that same ID, and fallback or late records do not restore hidden text. Later child records and trusted resume rounds publish only child-side messages with per-round IDs, never another parent linked entry, summary entry or session reference; replay and live reads share original-ID deduplication. Trusted resume rounds use the public resume `message` or a neutral label, never the revival wrapper or hidden fields. Non-final updates, including async tool results, defer fallback content until settlement, and fileless final results still get fallback content; a trusted resume with no new visible child records emits one sanitized result or neutral status for that round. Replayed history keeps its state unconfirmed: resume does not report stale running state, and only trusted live status (polled first for async runs) reports a child's current state
  - The parent outgoing message carries only a neutral label, never the child task, commands or results. Child tool calls, results, public replies and final output stay on the child session and reuse ACP tool/location translation, with transcript replay and incremental file following
  - Child tool presentation keeps parent behavior unchanged: a successful `read` of a path with a recognized code extension is wrapped in a fence long enough to survive backticks in the file, preserving text, indentation and any truncation notice; relative and absolute paths are both matched by extension, while non-code files, missing paths and failed results keep their original text. Replayed and resumed rounds do not republish old child messages or native edit diffs, and each resumed round updates the same child metadata card and footer from trusted snapshots. A successful `write` shows its sanitized call content as a bounded, Unicode-safe fenced preview explicitly labeled as written content, not a diff, unless trusted execution evidence allows the native diff described below; the preview is captured once at call time and released after the result, and failed writes, missing arguments and hidden arguments never preview content
  - A successful child `edit` with a visible, normal relative or absolute call path and a complete `details.patch` converts each unified hunk into ACP v1 native `diff` content (one diff per hunk, not a full-file claim). The path is resolved from the call arguments against the child cwd; patch header paths never become trusted and must cross-check to that same resolved path without reading the disk, including rejecting Unicode or quote candidate differences. The parser keeps context and blank lines and preserves each side's EOF newline semantics (a zero old side uses an empty string, not null), and uses actual patch lines even when Pi fuzzy-matched different request text. Any hidden marker in original args, result or details, any redaction marker in the path or patch, missing patch, only `details.diff`, failed edit, malformed or truncated structure, side-count mismatch, no-op hunk, input over 128 KiB UTF-8 or 32 hunks or 4096 lines, or serialized diffs over 256 KiB UTF-8 degrades the whole result to the existing text display with no partial diff. Without trusted write evidence `write` keeps its content preview, and parent-session behavior stays unchanged
  - A successful child `write` with trusted execution evidence renders an ACP v1 native diff instead of the content preview: a confirmed create uses `oldText: null` with green content, and an update uses bounded unified hunks (`oldText: ""` for an existing empty file). Evidence comes only from a packaged optional collector loaded into local child sessions of an ACP-managed root process (POSIX native or `exec` launch whose startup signal strictly matches the root process parent pid; shell-launched Pi, ordinary non-ACP Pi, external runners, placed machines and Windows do not enable it). The collector wraps Pi's built-in write only after confirming its ownership at run start, never replaces an explicit, ambient or later custom `write`, and records only bounded hunks or create content in a non-model custom session entry before the standard tool result. Collector-side evidence failures (session ID access, snapshots, evidence building or `appendEntry`) are isolated so they never replace a native success or mask a native error; abort is rechecked before the snapshot and after the pre-write snapshot so the write is refused and Pi's original error is preserved. The adapter accepts evidence only from a trusted child session file when the unique successful write call has the same branch, tool ID, visible resolved path, input digest and standard result. For updates, the adapter cross-checks every new and context hunk line, `newStart`/`newCount` bounds and EOF newline markers against the bounded model input; wrong content is rejected without emitting a diff. It rejects hidden, redacted, fabricated, duplicated, reordered, orphaned, cross-round, malformed or oversized records without releasing content. Evidence is bounded per record and per round, never reads the disk during replay, and falls back to the existing written-content preview when anything cannot be confirmed; parent `write`, child `edit`, notifications, footer and resume window behavior stay unchanged
  - A trusted ordinary async `subagent_resume` appends a new round to the original child ACP session and updates its original linked entry and activity summary instead of creating a second window. Reuse requires a trusted status snapshot owned by this parent with explicit `runId` equal to the async directory basename and an explicit `child` resume relation whose `revivedFrom` resolves in this parent to one known run by exact id, recorded alias, or unique 8+ character prefix; ambiguous, short, missing or untrusted sources create an independent child or keep fallback behavior without merging by title, index or path string. The target must be a trusted ordinary async single-child run with the same canonical child file, device/inode identity and SHA-256 of the already consumed prefix; the resume status itself must stay ordinary async single-child without truncation, workflow or external evidence. Overlapping active rounds reject reuse; failed or unsafe reuse makes one decision before publishing an independent window, so a later poll never re-merges or drops that announced window, while missing running relation/file evidence keeps the existing bounded retry. Each round starts at the verified cursor and requires Pi 0.91.0's fixed revival user record: after optional outer `Task: ` and `[Read from: ...]` prefixes and the output-instruction suffix, `Original run` must equal the full resolved source id, `Original session file` must resolve to the canonical child file, and `Follow-up` must trim-match the public `message` as the full tail, allowing preceding queued briefs. Matching uses only the fixed wrapper, never arbitrary text, timestamp, title or EOF; equal messages are not globally deduplicated, and boundaries are consumed once in parent event order. In strict mode, hidden, redacted, hidden-block, malformed or unparseable user records after visible content or inside a verified round stop like unverified boundaries in both live and replay; only hidden records provably in the initial pre-visible prefix stay skipped. Missing, malformed, mismatched or non-one-to-one boundaries stop merging from the earliest ambiguous round: confirmed earlier rounds stay, while fallback rounds emit one sanitized result or neutral status and never publish unverified tails, revival wrappers or internal paths. History replay pre-scans trusted parent launch/resume order and boundaries before publishing; an old launch never tails past its verified boundary, confirmed rounds keep each record once, and only the current active round's tailer resumes. Live old rounds stop at the next unverified boundary; only the active round updates shared child status, metadata card, footer, diffs and summary. Workflow relaunches accept only an exact `id` with matching `resumeOrigin.sourceRunId` and a consistent `reusedFrom`, never a prefix, alias, `index`, `options`, or message; external sources stay untrusted. Missing initial `running` evidence retries a bounded number of polls, then settles without a child. Partial updates and non-async results never synthesize a child; failed, conflicting, untrusted, external or expired history keeps only the ordinary resume tool card and does not synthesize child output. A rejected overlapping resume updates only its own tool record, and management action cards never include child session references or raw output details
  - Each child session gets one fixed-ID read-only `Model and context` status card (`subagent-metadata:<childSessionId>`) after registration. Its collapsed title shows the short real model and context summary when known. Async runs take the latest trusted status model/context and explicit context limit first, using the launch model only while the actual model is unknown; foreground runs use progress/results models and the latest window estimate; reopened sessions can use the latest valid child JSONL reply model and its `input + cacheRead`. A foreground result's startup model never overrides an observed progress or JSONL model. Hidden records, redacted markers and hidden nested fields are skipped, model labels are single-line and bounded, cumulative token totals never substitute for context occupancy or window size, empty or older snapshots never overwrite valid values, and the card updates only when visible values change
  - Each child session also receives a complete read-only footer `config_option_update` on its own session ID after its `subagent_update` registration, with fixed IDs and one fixed value ID per item. The array is ordered `[Context, Model]` because Zed reverses read-only config options, and each selected value's `name` carries its `Model: ` or `Context: ` prefix. Values reuse the same sanitized metadata and source priority as the card without sending a fabricated `usage_update`: a known model or context sends both items (`Model: unknown` when only context is known), and context renders `Context: 1.2k / 200k tokens`, `Context: 1.2k tokens`, `Context: unknown / 200k tokens`, or `Context: unknown` according to trusted used/window values. Counts below 1000 stay integers; thousands and millions use decimal `k`/`m`, rounded to one decimal with trailing zeros removed and `1000k` promoted to `1m`. Nothing is sent until any trusted value exists, and updates are deduplicated per child session ID by final display value. Replay suppresses footer updates while keeping the top card and accumulating metadata; reopening resends the latest full array for completed and running child sessions after the load response, and the parent session's configuration options stay unchanged
  - The parent session keeps an in-place activity summary card (`tool_call` / `tool_call_update`) with running/completed/failed/cancelled/unknown counts, current tool and path, elapsed time and short failure reasons; overlapping launch batches share one card, and a later batch starts fresh
  - `subagent-notify` (ordinary and workflow) and `subagent-incremental-child-notify` notifications attach their original user-facing body, in order, to the unique original `subagent` launch card or `subagent_resume` card when the notification matches its structured run ID/async directory. Incremental child notifications also require the fixed `childKey` shape and attach only to the unique card whose new workflow run ID matches; they never infer a card from the original launch or from an unverified child key, so a resumed workflow can learn child keys as they arrive. A resumed run's completion attaches only to the resume card, never the original launch card. Routing details are used only for matching and never appended to the card. Management action cards (`status`, `stop`, `steer`, ...) are not launch or resume cards and never receive notifications. Matching notifications are not also sent as assistant text; detached, scheduled, ambiguous or cardless notifications keep the original text. Replay and live delivery share compact handled-notification fingerprints, and newer card snapshots win over older held updates, so load races do not duplicate or overwrite content
  - Privacy boundary: only child session files validated under the parent session's trusted session directory and matching parent ownership, plus validated async `status.json` files owned by the current parent session, are read. Hidden/implicit context, the default fork task preamble, internal reasoning (`thinking`/`redacted_thinking`) and redacted values are omitted; a routine `[prompt redacted]` snapshot placeholder stays distinct from explicit hiding, so only a displayable launch task uniquely matched to the child fills the first child delegation, while missing launch tasks, snapshot-only tasks, resume history, real hidden flags, redacted launch arguments, explicitly hidden child records or ambiguous matching keep the neutral entry and are never filled from other sources; fallback or late records never restore hidden task text; unavailable or truncated data is shown as `unknown`
  - Without the client capability, subagent updates are not sent and pi tool events behave as before
- Skills are loaded by pi directly and are available in ACP sessions
- (Zed) `session/new` returns startup resource info (pi version, context, skills, prompts, extensions) in `_meta.piAcp.startupInfo`; the chat startup message keeps only the `New version available` notice, and independent errors still appear as before. You can omit the startup resources from that metadata by setting `quietStartup: true` in pi settings (`~/.pi/agent/settings.json` or `<project>/.pi/settings.json`). When `quietStartup` is enabled, `pi-acp` still emits a 'New version available' message if the installed pi version is outdated, unless the update check is disabled (see [Environment variables](#environment-variables)). Automatic rule injections (`pi-rules-injection`, `pi-rules-nudge`) are hidden from live and replayed chat without changing model input.
- (Zed) Session history is supported in Zed starting with [`v0.225.0`](https://zed.dev/releases/preview/0.225.0). Session loading / history maps to pi's session files. Sessions can be resumed both in `pi` and in the ACP client.
  - Replayed user messages preserve text and image blocks in order; blocks from one message share a `messageId`, and pure-image messages are restored as user messages
  - Historical assistant `toolCall` blocks without a `toolResult` are restored as failed cards with their available title, arguments and locations, without fabricated output, exit status or a running Bash terminal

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
- Subagent visibility is display-only: it does not implement child cancellation, steering, retry, or native model/usage controls; model and context are shown through the read-only child summary card and footer status bar and cannot be changed from them. Child edit diffs rely on Pi's persisted `details.patch`; unsupported or untrusted patches keep the original text display instead of a native diff. Child write diffs rely on optional evidence from the local ACP-managed collector; missing, broken, denied, conflicted or untrusted evidence keeps the written-content preview, and write evidence is not a tamper-proof boundary against local shell or extensions that can modify session files. Foreground children without an explicitly reported window field show their context count with the window marked unknown. It relies on pi-subagents writing child session files and async `status.json`. `PI_SUBAGENTS_TEMP_ROOT` is resolved relative to the session cwd when not absolute. Child sessions under custom pi-subagents session directories (`defaultSessionDir`/`sessionDir`) outside the parent session's trusted session root are rejected and shown as `unknown`. Missing/unreadable or rejected paths, truncated snapshots, and status files that cannot be read are reported as `unknown`; a lost process whose status file stays `running` can remain shown as running. Clients without native subagent count rendering (e.g. Zed ACP v1) see the parent activity summary as a tool card rather than a header counter.
- ~~ACP clients don't yet suport session history, but ACP sessions from `pi-acp` can be `/resume`d in pi directly~~

## License

MIT (see [LICENSE](LICENSE)).

The upstream and third-party material retains its original licenses, including [MIT](LICENSE). Original contributions to this fork for which hei-f owns the copyright are subject to [MITNC-1.0](LICENSE-MITNC), within the scope stated there. Earlier grants remain unaffected.
