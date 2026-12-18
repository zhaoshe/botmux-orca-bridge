# Architecture

## Process model

botmux spawns one provider process per botmux session and talks JSONL over stdin and stdout. The provider handles one session per process; a second `sessionId` is refused with `session_conflict` so two sessions can never share one Orca lineage by accident.

```text
src/index.ts            JSONL loop, command queue, stdout writer
src/protocol/           wire types, command validation, event builders
src/orca/cli.ts         spawns `orca ... --json`, parses the envelope, enforces timeouts
src/orca/adapter.ts     typed repo / worktree / agent / terminal operations
src/state/store.ts      one atomic JSON file per session
src/session.ts          lifecycle: start, resume, turn, cancel, detach, reattach, status
src/errors.ts           structured error codes
src/config.ts           environment parsing with range checks
```

Commands are processed in arrival order through a promise queue. A `turn` returns after its `busy` acknowledgement and continues in the background, so `cancel` and `detach` can run while the turn is in flight.

Each in-flight turn owns an `AbortController`, and both wait loops check it before every call. `detach` waits for the turn up to `ORCA_BRIDGE_DRAIN_TIMEOUT_S`, then aborts the controller, which stops the local `orca agent wait` or `orca terminal wait` process; the abandoned turn reports no `final`. `cancel` aborts only after the close receipt proves the stop, so a refused close leaves the turn waiting normally instead of spinning on an aborted signal.

## State mapping

| botmux state | Orca object |
|---|---|
| `generation` | increments on `rebuild`; never on `reattach` |
| `remoteSessionId` | Orca worktree `instanceId`, falling back to the worktree id |
| `agentThreadId` | Orca session id (`orca_session_id:<uuid>`) |
| `providerState` | worktree id and path, branch, surface, agent, terminal handle |

`providerState` carries no prompt text and no credentials. The local state file additionally keeps the last turn's id, request id, phase, attempt count and a 32-character content hash so a restart can decide whether a send was accepted.

## Exactly-once rules

- Launch: the state file is written with `status: starting` before Orca is called. If the reply is lost, the error's `--retry-launch` id is persisted and the next attempt replays it. Without an id, a per-session or child worktree is adopted by its deterministic name before anything new is created; `existing` mode has no name to adopt by, so it fails closed with `reconcile_failed` and asks a person to inspect Orca instead of launching a second session.
- Send: the turn is persisted before the `busy` acknowledgement. A lost `agent send` or `terminal send` reply keeps the turn pending; a retry of the same `turnId` replays it with the `--retry-request` id from the error. When the CLI gives no retry id the outcome is unknown, so the retry is refused with `send_failed` and the user must send a new message. Only a structured refusal from Orca, which proves nothing was accepted, discards the turn.
- Wait: `orca agent wait` is idempotent for a request id. A turn that times out, reads as `shared` or `unproven`, or cannot be read stays pending with its request id, and a retry of the same `turnId` re-waits on that id instead of sending again. Only `fenced` and `refused`, which prove the turn never ran, discard it.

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

## Verified and unverified CLI shapes

Verified against Orca CLI 1.4.313 on the development machine: `repo list`, `worktree list`, `agent list`, `agent show`, `agent read`, `agent launch`, `agent send`, `agent wait`, `terminal show`, `terminal wait` and `terminal close` JSON output. Notable shapes: `agent launch` puts `outcome`, `receipt` and `worktreeId` at the top level of `result`; a chat is `outcome.kind: "structured"` with the session id in `outcome.sessionId`; `agent send` returns its request id under `result.receipt.requestId`; `agent wait` reports `result.status`; `terminal wait` nests its result under `result.wait`; `terminal close` reports `result.close.ptyKilled`. `terminal send` success is parsed from `result.send.prompt.requestId` with top-level fallbacks. The live smoke script exercises these against a real runtime.

Only the close receipt proves a terminal stopped. `terminal show` has no status field, and a sleeping terminal reports `connected: false` and `writable: false` just like a closed one, so the show result is logged as auxiliary evidence and `reattach` treats a terminal as gone only when Orca reports it `orphaned`.
