# Architecture

## Process model

botmux spawns one provider process per botmux session and talks JSONL over stdin and stdout. The provider handles one session per process; a second `sessionId` is refused with `session_conflict` so two sessions can never share one Orca lineage by accident.

`ORCA_BRIDGE_TARGET` selects one of two mappings:

- `agent` (default): one Orca worktree or workspace plus an agent session. The bridge creates and tracks the worktree.
- `bot-chat`: one orchestration Run plus one Orca Bot chat. The Bot owns worktrees, workers and its own memory/skills. The bridge sends questions to the chat and reads the Bot's reply from the Run inbox.
  - `coordinator` mode binds every botmux session to one shared chat.
  - `source-scoped` mode binds one chat per Feishu source (group, topic or private user and Bot), classified through the public botmux `interaction-context` API and the documented host source env. An Item owned by another conversation is handed to its owning coordinator instead of being executed from the source chat. See [source-scoped-routing.md](source-scoped-routing.md).

```text
src/index.ts            JSONL loop, command queue, stdout writer
src/protocol/           wire types, command validation, event builders
src/orca/cli.ts         spawns `orca ... --json`, parses the envelope, enforces timeouts
src/orca/adapter.ts     typed repo / worktree / agent / terminal / orchestration / bot-chat operations
src/state/store.ts      one atomic JSON file per session
src/state/source-bindings.ts  atomic source-key -> Orca chat mappings
src/source-routing.ts   source identity, classification, keys and handoff prompts
src/botmux/context.ts   public `botmux interaction-context` CLI reader
src/session.ts          lifecycle: start, resume, turn, cancel, detach, reattach, status
src/errors.ts           structured error codes
src/config.ts           environment parsing with range checks
```

Commands are processed in arrival order through a promise queue. A `turn` returns after its `busy` acknowledgement and continues in the background, so `cancel` and `detach` can run while the turn is in flight.

Each in-flight turn owns an `AbortController`, and every wait loop checks it before each call. `detach` waits for the turn up to `ORCA_BRIDGE_DRAIN_TIMEOUT_S`, then aborts the controller, which stops the local `orca agent wait`, `orca terminal wait` or `orca orchestration check --wait` process; the abandoned turn reports no `final`. Terminal agent `cancel` aborts only after the close receipt proves the stop, so a refused close leaves the turn waiting normally instead of spinning on an aborted signal. Bot-chat `cancel` never aborts a turn: it closes the bridge session only if no local turn is active and `orca agent read` reports a non-working state.

## State mapping

| botmux state | Orca object |
|---|---|
| `generation` | increments on `rebuild`; never on `reattach` |
| `remoteSessionId` (agent) | Orca worktree `instanceId`, falling back to the worktree id |
| `agentThreadId` (agent) | Orca session id (`orca_session_id:<uuid>`) |
| `remoteSessionId` / `agentThreadId` (bot-chat) | the same Bot chat id |
| `providerState` (agent) | worktree id and path, branch, surface, agent, terminal handle |
| `providerState` (bot-chat) | `target`, `botName`, `runId`, `chatId`, `chatTitle`, surface, agent |
| `providerState` (source-scoped) | the bot-chat fields plus `botChatMode`, `rulesHash`, `sourceKind` and a hashed `sourceKey` |

`providerState` carries no prompt text and no credentials. The local state file additionally keeps the last turn's id, request id (agent) or question message id (bot-chat), phase, attempt count and a 32-character content hash so a restart can decide whether a send was accepted. Bot-chat state also keeps `runId`, `chatId`, `chatTitle`, `botName` and the opening-send reconciliation fields; it never stores the prefixed caller identity. Coordinator and source-scoped modes persist a bounded (up to 8000 characters) cleaned copy of each scoped turn's request text for transcript and handoff reuse; it is untrusted input, not a trusted instruction. Plain bot-chat message bodies are not persisted.

For a bot-chat turn the bridge prefixes the body with the host-attested
`trustedCaller` identity (or `unknown`) and marks it as untrusted input. The
prefix is for the Bot's context only; it is not an authorization decision and
is not persisted.

## Exactly-once rules

- Launch: the state file is written with `status: starting` before Orca is called. If the reply is lost, the error's `--retry-launch` id is persisted and the next attempt replays it. Without an id, a per-session or child worktree is adopted by its deterministic name before anything new is created; `existing` mode has no name to adopt by, so it fails closed with `reconcile_failed` and asks a person to inspect Orca instead of launching a second session.
- Send: the turn is persisted before the `busy` acknowledgement. A lost `agent send` or `terminal send` reply keeps the turn pending; a retry of the same `turnId` replays it with the `--retry-request` id from the error. When the CLI gives no retry id the outcome is unknown, so the retry is refused with `send_failed` and the user must send a new message. Only a structured refusal from Orca, which proves nothing was accepted, discards the turn.
- Wait: `orca agent wait` is idempotent for a request id. A turn that times out, reads as `shared` or `unproven`, or cannot be read stays pending with its request id, and a retry of the same `turnId` re-waits on that id instead of sending again. Only `fenced` and `refused`, which prove the turn never ran, discard it.
- Bot-chat Run: `run-create` is persisted before the opening send. A lost Run reply is replayed with `--retry-request` when one is available; without one the next start fails closed rather than silently creating another Run.
- Bot-chat start: the Run is created first, then one opening question creates the chat. The send result has no chat id, so the provider recovers it from the question's `to` in `orchestration inbox --run` or by matching the unique `botmux: <slug>` title through `bot chats --all`. A lost opening reply is reconciled by title or inbox before replaying with `--retry-request`; if neither proves a chat and no retry id exists, start fails closed and never creates a second chat. `rebuild` keeps the Run and creates a new chat with the next generation's title.
- Source-scoped start: the provider resolves and freezes the source identity, then under a per-key `source-locks/source-<sha256(keyHash)>.flock` kernel mutex reads `<stateDir>/source-bindings/<keyHash>.json` and its separate `.json` reservation. A persisted chat id without its verified binding, a missing, closed or ambiguous mapped chat, and a title-only match all fail closed (`state_mismatch`, `remote_gone` or `reconcile_failed`); a chat is never adopted by title or silently replaced. A `prepared` reservation is cleared, a `sending` one is reconciled only from the opening question's own Run-inbox receipt, and otherwise one chat is created through an opening question and the binding is persisted atomically. Ordinary turns and ready-state start recovery re-check that binding; an unresolved handoff is a durable quarantine that blocks new source turns until a positive receipt settles it. `rebuild` is refused.
- Bot-chat send and wait: the turn is persisted before `busy`; the question is sent with `--from run:<runId>` so the Bot's reply is addressed to the Run inbox. A lost send with a retry id is replayed; without one the turn remains ambiguous and is never resent. The wait uses `orca orchestration check --wait` inside `ORCA_BRIDGE_MAX_TURN_WAIT_S`, with read-only `orchestration inbox --run` reconciliation before waiting and after a timeout. A matching reply is found by `payload.requestId` (or `thread_id`) and the chat id; a timeout leaves the message id persisted and a retry only waits again. Detach aborts the local `check --wait` process and keeps the chat.

## Turn outcomes

| Orca wait outcome | Provider result |
|---|---|
| `done` | read transcript, emit `final` |
| `shared` | `failure turn_shared`, status `ambiguous` |
| `timed_out` | keep waiting within `ORCA_BRIDGE_MAX_TURN_WAIT_S`, then `failure turn_timeout`, status `ambiguous`, retryable |
| `unproven` | `failure turn_unproven`, status `ambiguous` |
| `fenced` | `failure turn_fenced` |
| `refused` | `failure turn_refused` |

Terminal sessions wait for `tui-idle`, then read the agent transcript. Idle alone is never treated as completion.

Bot-chat waits for a reply mail in the Run inbox. The reply's `body` is the
`final`; a reply with a missing body is `no_reply`, and no correlated reply
within `ORCA_BRIDGE_MAX_TURN_WAIT_S` is `turn_timeout` with status `ambiguous`
and `retryable: true`. The opening question's reply is ignored because its
`payload.requestId` does not match the current turn's message id.

## Verified and unverified CLI shapes

Verified against Orca CLI 1.4.313 for the agent path: `repo list`, `worktree list`, `agent list`, `agent show`, `agent read`, `agent launch`, `agent send`, `agent wait`, `terminal show`, `terminal wait` and `terminal close` JSON output. Notable shapes: `agent launch` puts `outcome`, `receipt` and `worktreeId` at the top level of `result`; a chat is `outcome.kind: "structured"` with the session id in `outcome.sessionId`; `agent send` returns its request id under `result.receipt.requestId`; `agent wait` reports `result.status`; `terminal wait` nests its result under `result.wait`; `terminal close` reports `result.close.ptyKilled`. `terminal send` success is parsed from `result.send.prompt.requestId` with top-level fallbacks. The live smoke script exercises these against a real runtime.

Verified against Orca CLI 1.4.316 for the bot-chat path: `orchestration run-create`, `orchestration send`, `orchestration check --wait`, `orchestration inbox` and `bot chats`. The exact shapes, including the Run-mailbox sender rule, reply correlation fields, title prefix and keepalive/timeout output, are recorded in [docs/bot-chat-spike.md](bot-chat-spike.md). The Bot's "Who can ask" policy for Run mail is not verified by this bridge.

Only the close receipt proves a terminal stopped. `terminal show` has no status field, and a sleeping terminal reports `connected: false` and `writable: false` just like a closed one, so the show result is logged as auxiliary evidence and `reattach` treats a terminal as gone only when Orca reports it `orphaned`.
