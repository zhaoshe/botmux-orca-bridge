# Security

## Trust boundaries

The provider trusts two parties: the botmux daemon on stdin and the local Orca runtime through its CLI. It opens no ports and makes no network requests of its own.

In `bot-chat` mode the provider also sends messages to a configured Orca Bot
and reads that Bot's reply from an orchestration Run. This makes the bridge a
privilege channel: anyone who can drive the botmux session can ask the Bot to
act with its skills, memory and Orca access. Botmux's `allowedUsers` is the
gate on that side; the bridge performs no additional user authorization.

## What is stored

State files hold Orca identifiers, a generation counter, a worktree path or
bot-chat Run/chat identifiers, and a bounded SHA-256 prefix of the last prompt.
They never hold caller identities, tokens or cookies. In source-scoped mode
the state also persists, per turn, a cleaned copy of the request text capped at
8000 characters, so a cross-conversation handoff and its retries can reuse the
original request; that text is untrusted input, not a trusted instruction.
Source-scoped state additionally retains up to four unconfirmed final replies
until the pinned host acknowledges durable handoff with `final_ack`; those
entries are bounded but may contain the Bot's final content. Files are written
with mode 0600 inside a 0700 directory.

In source-scoped mode the bridge also stores, under
`<stateDir>/source-bindings/`, one JSON file per source key hash containing the
kind, Orca chat UUID and display title. The canonical source key (which
contains Feishu chat, topic root and private user identifiers) is derived at
runtime from the authoritative host observation and is never persisted.
Stable `.flock` mutex files and separate `.json` reservations live under
`<stateDir>/source-locks/` and `<stateDir>/coordinator-locks/`. A `.flock`
file contains only diagnostic owner metadata (PID, host, random token,
timestamp); the kernel lock, not that metadata or file age, is the ownership
authority.

## What is logged

Logs go to stderr as JSON lines. Prompt text passed to `--prompt`, `--text` or
`--body` is replaced by its length before logging.

## Fail-closed rules

- Unknown command types, malformed lines and oversized lines are rejected; a valid `requestId` receives a `failure`.
- A `resume` whose generation or lineage differs from the persisted state is refused.
- A bot-chat start or turn whose send outcome cannot be proven is refused rather than resent. Title or inbox reconciliation must prove the existing chat/question before the bridge proceeds.
- A turn whose outcome cannot be attributed (`shared`, `unproven`) ends in `ambiguous`, never in a fabricated `final`.
- A chat `cancel` is refused because no public Orca CLI can prove the stop.
- A bot-chat `cancel` closes only the bridge session and only when there is no active bridge turn and Orca reports a non-working turn state. Otherwise it fails without changing session state, and the failure is retryable.
- A terminal `cancel` is only reported `closed` after `orca terminal show` reports `exited`.
- In source-scoped mode a source that the public `interaction-context` API and
  the documented host source env cannot classify fails closed with
  `source_unresolved`; a classification that changes after trusted ingress
  fails with `source_mismatch`. A turn without a host-attested
  `trustedCaller` actor fails closed; the host source env is used only at
  start/resume. A persisted chat id without its verified source binding, a
  missing, closed or ambiguous mapped chat, or a title-only match is never
  silently adopted or replaced.
- A source-scoped `resume` never executes a recovered re-wait on its own: it
  keeps the recovery state and requires a host-attested `turn` retry with a
  live `canTalk` check. Ordinary turns and ready-state start recovery also
  re-verify the source-to-chat binding, and an unresolved handoff quarantines
  the source and its target reservation until a positive receipt settles it.
- A source-scoped Item read that is denied, unavailable, malformed or fails
  ownership/cursor verification fails the turn (`read_failed`) instead of
  accepting the source chat's own reply or dispatching a replacement worker.
- A source-scoped native `NO_REPLY` is never inferred from text, titles or an
  ended notice alone. The bridge requires the correlated native question,
  done state, exact final `NO_REPLY`, zero Run tasks and no Item/handoff before
  emitting the pinned host's silence sentinel; missing, truncated or ambiguous
  evidence keeps the turn waiting. The final proof uses strict readers for the
  full Run inbox (count/cursor/completeness), `agent show` and `agent read`;
  malformed, shortened, truncated or unreadable evidence fails closed. The
  exact source-to-chat binding is revalidated again before settlement and
  before any old-reservation reconciliation clears a reservation. The shared
  Bot memory privacy limit remains unchanged.
- Source-scoped final outcomes are retained in bounded `pendingFinals` state
  before the chat reservation is cleared or the final event is emitted. The
  pinned host receives them through `ready.pendingFinals` and clears them only
  with `final_ack`. An exact original-turn retry with fresh host-attested
  actor/canTalk authority may replay the retained final without resending the
  question; a different turn cannot receive it. This is a bounded replay
  protocol, not an atomic transaction with the host: without an acknowledgement
  the oldest retained entry can eventually be displaced after four unconfirmed
  finals, and the host must deduplicate by turn identity.
  Unacknowledged outcomes are never evicted: at most four are admitted, a
  fifth turn is refused before dispatch, and `ready.pendingFinals` offers only
  the entries that fit the host's serialized line limit (the rest stay retained
  for the next ready). A `final_ack` clears a crash-left reservation or
  `lastTurn` only when every persisted original-identity field matches, and a
  lock-blocked acknowledgement keeps the outcome and reports a retryable
  failure instead of reporting success with a lost result.
- A legacy directory-style `.lock` path is never removed, renamed or adopted
  as a mutex. If present, the affected operation fails closed with
  `state_corrupt` until all old providers are idle and an explicit migration or
  fresh state directory is used; old and new lock implementations must not run
  together. Durable `.json` reservations are retained across crashes and are
  reconciled only from exact receipts after acquiring the kernel mutex.
- A cross-conversation Item handoff verifies both source and target privacy
  from bridge-owned source bindings before exposing any Item metadata. A
  private source, a private target, or an unknown target privacy is refused
  (`handoff_blocked`); `item.chat.kind` alone is never proof of audience.
  Independent conversations do not isolate the Bot's own shared memory.

## Deployment guidance

- Run the provider as the same unprivileged user that runs Orca; it needs no elevated rights.
- Keep `ORCA_BRIDGE_STATE_DIR` out of shared locations.
- Do not put credentials in the botmux `env` block; the provider does not need any.
- For bot-chat mode, verify the configured Bot's "Who can ask" behaviour for Run mail and keep botmux `allowedUsers` tightly scoped. Treat the `trustedCaller` identity prefix as untrusted input, not authorization.
- Give each bot-chat provider its own live Orca terminal identity; `run-create` and `check --run` bind the Run to that identity.
- Disable botmux's own worktree commands for this bot to avoid two owners for one worktree. In bot-chat mode the Bot owns worktrees and workers; the bridge never creates or removes them.
