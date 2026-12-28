# botmux-orca-bridge

A [botmux](https://github.com/deepcoldy/botmux) `remote-runner` v1 provider that maps each botmux session to an [Orca](https://github.com/stablyai/orca) agent session or Orca Bot chat on the same machine.

botmux keeps doing what it is good at: IM routing, groups and topics, per-user permissions, cards, attachments, approvals, streaming, identity and delivery receipts. Orca keeps owning projects, Git worktrees, chat and terminal sessions, and account policy. This bridge only translates the `botmux.remote-runner` protocol into public Orca CLI calls and maps state between the two. It contains no botmux code, no Orca code, and no IM SDK.

## Status

Early, same-host only. The default `agent` target implements `start`, `resume`, `turn`, `detach`, `reattach` and `status`, plus `cancel` for terminal sessions. The opt-in `bot-chat` target maps the session to an Orca Bot chat, supports `cancel` for idle sessions, and advertises `terminal_screen` so the botmux Web Terminal shows a read-only transcript of the Orca conversation. Bot-chat sessions can share one coordinator chat (`coordinator`) or opt into one conversation per Feishu source ([source-scoped](docs/source-scoped-routing.md)). See [Limitations](#limitations) before deploying.

## How it fits

```text
IM frontend (botmux)
        |
        | botmux.remote-runner v1 (JSONL over stdin/stdout)
        v
botmux-orca-provider (this repo; spawned by the botmux daemon)
        |
        | public orca CLI --json (same machine)
        v
Orca runtime
        +-- agent target: Orca-managed Git worktree + agent session
        +-- bot-chat target: Run + Orca Bot chat (the Bot owns worktrees)
        +-- paired Orca desktop and mobile clients
```

In `bot-chat` mode the provider creates one orchestration Run and sends each
turn to the configured Bot chat. The Bot's reply comes back through the Run
inbox; the provider does not create an Orca worktree or agent session.

The provider listens on no port. stdout carries protocol lines only; logs go to stderr.

## Install

Requires Node.js 20 or newer and an Orca CLI on `PATH` (or named by `ORCA_BIN`).

```bash
npm install
npm run build
```

The executable entry point is `bin/botmux-orca-provider`, which runs the built `dist/index.js`.

## botmux configuration

Field names follow the botmux version you run; this is the shape the provider expects.

```json
{
  "cliId": "remote-runner",
  "backendType": "remote-runner",
  "cliPathOverride": "/abs/path/to/botmux-orca-bridge/bin/botmux-orca-provider",
  "remoteRunner": {
    "expectedProvider": "orca",
    "requiredCapabilities": ["start", "resume", "turn", "detach", "reattach", "status"]
  },
  "defaultWorkingDir": "/abs/path/to/repo",
  "env": {
    "ORCA_BRIDGE_AGENT": "codex",
    "ORCA_BRIDGE_SURFACE": "chat",
    "ORCA_BRIDGE_WORKTREE_MODE": "per-session"
  }
}
```

In agent mode, add `"cancel"` to `requiredCapabilities` only when `ORCA_BRIDGE_SURFACE` is `terminal`. A chat surface does not advertise `cancel`, so a handshake that requires it fails closed instead of promising a stop the public Orca CLI cannot prove.

For the opt-in bot-chat target, replace the env block. This target advertises
`cancel` regardless of `ORCA_BRIDGE_SURFACE`:

```json
{
  "env": {
    "ORCA_BRIDGE_TARGET": "bot-chat",
    "ORCA_BRIDGE_BOT": "<bot-name>"
  }
}
```

`ORCA_BRIDGE_BOT` is required for `bot-chat`. The provider process also needs a
live Orca terminal identity (`ORCA_TERMINAL_HANDLE`) so it can create and own
its Run; see [docs/deployment.md](docs/deployment.md).

To route multiple botmux sessions through one Bot chat, opt into
[`coordinator` mode](docs/coordinator-delivery.md). It can bind an existing UUID
or reuse, reopen, or create a chat by title (for example, `BotMuxBridge`).
Sessions sharing a chat must share one state directory; turns are serialized per
chat, and idle cancel closes only the requesting session.

To give each Feishu source its own Orca conversation while keeping Item
coordination across sources, opt into
[`source-scoped` mode](docs/source-scoped-routing.md):

```json
{
  "env": {
    "ORCA_BRIDGE_TARGET": "bot-chat",
    "ORCA_BRIDGE_BOT": "<bot-name>",
    "ORCA_BRIDGE_BOT_CHAT_MODE": "source-scoped",
    "ORCA_BRIDGE_SOURCE_ROOT": "/absolute/approved/working-directory",
    "ORCA_BRIDGE_STATE_DIR": "/absolute/independent/source-state"
  }
}
```

The provider classifies a source through the public botmux
`interaction-context` API (and the documented host-injected source env when an
ownerless group has no actor yet), binds one chat per group, thread/topic or
private user and Bot, and hands an Item that belongs to another conversation to
its owning coordinator instead of executing it from the source chat.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ORCA_BIN` | `orca` | Orca CLI path |
| `ORCA_ENVIRONMENT` | `local` | Only `local` is supported in this version |
| `ORCA_BRIDGE_STATE_DIR` | `~/.local/state/botmux-orca-bridge` | State directory (0700) |
| `ORCA_BRIDGE_TARGET` | `agent` | `agent` or `bot-chat` |
| `ORCA_BRIDGE_BOT` | none | Orca Bot name; required when `ORCA_BRIDGE_TARGET=bot-chat` |
| `ORCA_BRIDGE_BOT_CHAT_MODE` | `per-session` | `per-session`, `coordinator` or `source-scoped` |
| `ORCA_BRIDGE_SOURCE_ROOT` | none | Absolute shared working directory for `source-scoped` mode |
| `ORCA_BRIDGE_SOURCE_LOCK_WAIT_S` | `60` | Per-source lock wait, 1 to 86400 seconds (`source-scoped`) |
| `ORCA_BRIDGE_BOTMUX_BIN` | `botmux` | botmux CLI used for `interaction-context` (`source-scoped`) |
| `ORCA_BRIDGE_COORDINATOR_CHAT` | none | Explicit open non-Home chat UUID; mutually exclusive with the title |
| `ORCA_BRIDGE_COORDINATOR_CHAT_TITLE` | none | Shared non-Home chat title suffix |
| `ORCA_BRIDGE_COORDINATOR_ROOT` | none | Absolute working directory required in coordinator mode |
| `ORCA_BRIDGE_COORDINATOR_LOCK_WAIT_S` | `60` | Shared chat lock wait, 1 to 86400 seconds |
| `ORCA_BRIDGE_AGENT` | `codex` | Orca agent id (agent target) |
| `ORCA_BRIDGE_SURFACE` | `chat` | `chat` or `terminal` (agent target) |
| `ORCA_BRIDGE_WORKTREE_MODE` | `per-session` | `per-session`, `existing` or `child` (agent target) |
| `ORCA_BRIDGE_PARENT_WORKTREE` | none | Parent selector for `child` mode (agent target) |
| `ORCA_BRIDGE_BASE_BRANCH` | none | Base ref for new worktrees (agent target) |
| `ORCA_BRIDGE_WAIT_TIMEOUT_S` | `60` | One `agent wait` or `orchestration check --wait` call, 1 to 600 seconds |
| `ORCA_BRIDGE_MAX_TURN_WAIT_S` | `1800` | Total turn budget before `turn_timeout`, 1 to 86400 seconds |
| `ORCA_BRIDGE_POLL_MS` | `1000` | Terminal idle or bot-chat wait-loop pause |
| `ORCA_BRIDGE_PROGRESS_POLL_MS` | `3000` | Per-session bot-chat `agent read` interval; `0` disables polled progress and tool activity |
| `ORCA_BRIDGE_DRAIN_TIMEOUT_S` | `12` | How long `detach` waits for an active turn |
| `ORCA_BRIDGE_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `ORCA_BRIDGE_CLI_TIMEOUT_MS` | `120000` | Per CLI call timeout; bounded wait calls get their own timeout |

## Behaviour

- Agent `start` resolves `cwd` to an Orca project by longest path prefix, registers it when missing, then creates a per-session worktree with its agent (`per-session`), launches an agent in the existing workspace (`existing`), or creates a child worktree (`child`). The real `worktreeId`, path, branch and `launch.outcome.kind` are recorded before `ready` is sent. A chat request that Orca turns into a terminal is recorded as a terminal.
- Agent `turn` persists the turn, acknowledges with `status: busy`, then sends once. A lost `agent send` reply is replayed with `--retry-request`; a lost launch reply with `--retry-launch`. The reply is read from the Orca transcript, never from a terminal screen. `shared`, `timed_out`, `unproven`, `fenced` and `refused` wait outcomes map to explicit failures.
- Bot-chat `start` creates one Run and sends an opening question to a new Bot chat, naming the session's requested working directory so the Bot can choose its own worktree. The chat id is recovered from the Run inbox or by matching the unique `botmux: <session-slug>` title through `bot chats`; a lost opening reply is reconciled before any replay, so it never creates a second chat. The bot owns worktrees and workers in this mode; the bridge does not call repo, worktree or agent APIs.
- Bot-chat `turn` persists the turn, acknowledges with `status: busy`, prefixes the caller identity supplied by botmux (`trustedCaller`, or `unknown`), and sends one question with `--from run:<runId>`. It waits with `orchestration check --wait` inside `ORCA_BRIDGE_MAX_TURN_WAIT_S` and uses the correlated reply `body` as `final`. Correlation uses `payload.requestId` (or `thread_id`) first, then the chat id and `Re: <subject>` subject. A timed-out turn is `turn_timeout` with status `ambiguous`; a retry only keeps waiting on the saved message id. A lost send with a retry id is replayed with `--retry-request`; without one it stays ambiguous and is never resent.
- Per-session bot-chat `progress`: after the `status: busy` acknowledgement, the bridge polls `orca agent read <chatId> --limit 100` for new transcript entries. Protocol-v1 turns use visible assistant messages as a fallback to structured progress. Polled text has a 64 KB or 100-entry limit; read failures only log, and polling stops at the turn's terminal event. Coordinator mode instead accepts only explicit request-correlated milestones, not shared chat transcript or tool entries.
- Bot-chat `turn_activity` and `turn_cot`: botmux 3.86.0 uses these events to show tool activity in the card. The same poll emits a category for each new tool and an append-only snapshot of call names and completion markers (up to 64 calls and their results). No private reasoning, arguments, or tool output is included. Orca exposes no call IDs, so tracking is best effort across the newest 100 entries; calls missed between polls cannot be recovered.
- Bot-chat `terminal_screen`: after `ready` on `start` and `resume`, and after every turn's `final`, the bridge reads `orca orchestration inbox --run <runId> --full --limit 200` and `orca agent read <chatId> --limit 100`, then publishes a compact text transcript. The Run mail section has a header with bot, chat and Run, then one time-and-sender block per message; question bodies use `<user_message>` when present and otherwise drop botmux's hidden envelope blocks and `[botmux IM sender (untrusted): ...]` prefix, and the opening message becomes a short session line. A second `--- Orca chat 记录（最近 N 条）---` section follows with the Orca chat's own entries: tool calls as `[tool <name>: <state>]`, messages as `<role>: <text>`, and other entries in `orca agent read`'s text form. The combined snapshot keeps the newest content within about 200 KB, caps long lines, and uses `generation` from the current backend state with a strictly increasing `sequence` persisted across restarts. If the inbox or agent read fails or returns nothing, a short explanatory line is shown instead of failing the turn.
- Agent `cancel` closes the terminal and verifies the stop. It never deletes the worktree. Bot-chat `cancel` closes the bridge session when no local turn is active and `orca agent read` reports a non-working state, leaving the Orca chat intact. Active or unverified turns yield a retryable failure.
- Source-scoped `start` resolves the authoritative source through `botmux interaction-context` (or the documented host source env for an ownerless group without an actor), then reuses, reopens or creates exactly one Orca chat for that source key under a per-key cross-process lock and atomic binding file. Only a correlated opening receipt proves a created chat; a title is display-only, and a missing, closed or ambiguous mapped chat fails closed and is never silently replaced. Different source keys run concurrently while one source's turn and handoff lifecycle stays serialized across providers. When a source request binds an Item owned by another conversation, the bridge hands the original request to that owning coordinator and relays its reply, preserving the original request identity and publishing Item milestones only to the original source. Source-scoped mode also advertises the pinned host's `final_ack` capability, retains a bounded unconfirmed terminal outcome in `ready.pendingFinals`, and revalidates the exact source binding and work fence before settling. See [docs/source-scoped-routing.md](docs/source-scoped-routing.md).
- `detach` waits up to the drain timeout for the active turn, keeps the Orca session or Bot chat, and reports `detached`. Agent `reattach` verifies the worktree and session still exist; bot-chat `reattach` verifies the chat through `bot chats --all`. Both report `ready` with the same generation.
- Agent `resume` with `rebuild` advances the generation and creates a new worktree and session. Bot-chat `rebuild` advances the generation and opens a new chat in the same Run, leaving the old chat in Orca as history. `close-control` only rehydrates for `cancel` and refuses turns. A generation, target or lineage mismatch fails closed.
- State is one JSON file per botmux session, written atomically with mode 0600. It stores IDs, generation and a bounded content hash, not credentials. Coordinator and source-scoped modes also persist bounded (up to 8000 characters) cleaned request text per scoped turn for transcript and handoff reuse, and keep stable `.flock` mutex files plus separate `.json` reservations in the shared state directory. Legacy `.lock` directories are never reclaimed; they fail closed for an idle-gated migration or fresh state directory.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Tests run against `test/fixtures/fake-orca/orca.mjs`, a deterministic stand-in for the Orca CLI that records every call and can simulate a lost reply after the side effect. It covers Run creation, bot mail send/check/inbox, chat listing and reopening, delayed Bot replies and lost sends. No test touches a real Orca runtime. Live spike findings for the Bot chat shapes are in [docs/bot-chat-spike.md](docs/bot-chat-spike.md).

`npm run smoke` runs `scripts/live-smoke.mjs` against a real Orca on a throwaway repository. It is opt-in and never runs in CI; see [docs/deployment.md](docs/deployment.md).

## Limitations

- Same host only. The botmux daemon, this provider and the Orca runtime must run on one machine; cross-host relay is left for a later phase.
- `cancel` cannot interrupt an Orca Bot turn. It closes only an idle bot-chat bridge session; chat-surface agent sessions do not support `cancel`.
- Bot-chat mode requires a live Orca terminal identity (`ORCA_TERMINAL_HANDLE`); `run-create` and `check --run` are bound to that terminal, and a bare process without one fails with `no_active_sender_terminal`. Give each concurrent provider its own terminal identity.
- Bot-chat mode is a privilege channel. Botmux's `allowedUsers` is the only admission gate on the IM side, and the configured Bot's "Who can ask" behaviour for Run mail must be verified before deployment. The bridge prefixes the host-attested `trustedCaller` identity, but that prefix is untrusted input to the Bot and is not an authorization check.
- In bot-chat mode the Bot owns worktrees and workers. The bridge never creates, cancels or removes them, and botmux's own worktree commands should stay disabled so two lifecycles do not stack.
- Terminal replies come from the agent transcript. If a terminal agent has not reported a transcript to Orca, the turn fails with `no_reply` rather than guessing from the screen.
- A terminal agent may show an interactive notice (for example a CLI update prompt). Orca blocks the send until a person answers it once in Orca; the bridge reports `send_failed` with Orca's reason.
- Agent-mode worktree cleanup belongs to Orca. The bridge never removes a worktree; use Orca or a documented cleanup command.
- Bot-chat progress is not token-level model output. Stable botmux 3.86.0 routes plain `progress` to terminal `onData`, not a card callback. [Bound Item updates](docs/coordinator-delivery.md#item-progress) also use `turn_cot` public-summary snapshots for the host's native/process display, subject to its display switches; unbound tools and private reasoning are omitted. The bridge cannot invent absent milestones and does not advertise `turn_todos` or `turn_notice`. The original formal reply remains `final`.
- Source-scoped routing depends on the public botmux `interaction-context` host IPC and its documented source env. A provider process that cannot reach the host daemon (or a document, HTTP or headless session that has no Feishu chat identity) fails closed with `source_unresolved`; the bridge never guesses a source from titles or prompt text. Independent conversations do not isolate the Bot's own shared memory. A private-source request whose Item belongs to another conversation is refused (`handoff_blocked`) rather than moving private content into a shared chat. Fake-Orca tests do not prove a real Bot's semantic Item routing or handoff compliance.
- Bot-chat `terminal_screen` is a read-only text transcript, not a live PTY: the web terminal is a follower pinned to the published 120x40 grid and the bridge does not advertise or accept `terminal_input` or `terminal_resize`. Snapshots refresh on `start`, `resume` and each `final`; they are not a byte stream, hidden botmux prompt context is intentionally stripped, and the Orca chat record covers at most the newest 100 entries from `orca agent read`.
- Disable botmux's own `/repo wt` and `/tw` style flows for this bot so the two worktree lifecycles are not stacked.
- Optional capabilities such as `turn_steer`, `outbound_message`, `session_tool`, `terminal_input` and `terminal_resize` are not implemented and are not advertised. `final_ack` is advertised only when source-scoped bot-chat mode is configured, with bounded `ready.pendingFinals` replay.

## License

MIT
