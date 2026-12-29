# Source-Scoped Conversations

`ORCA_BRIDGE_BOT_CHAT_MODE=source-scoped` replaces the single shared
coordinator conversation with one Orca conversation per Feishu source. It is
opt-in; `per-session` and `coordinator` keep their defaults and behaviour.

```sh
ORCA_BRIDGE_TARGET=bot-chat
ORCA_BRIDGE_BOT=<bot-name>
ORCA_BRIDGE_BOT_CHAT_MODE=source-scoped
ORCA_BRIDGE_SOURCE_ROOT=/absolute/approved/working-directory
ORCA_BRIDGE_STATE_DIR=/absolute/independent/source-state
# optional
ORCA_BRIDGE_BOTMUX_BIN=botmux
ORCA_BRIDGE_SOURCE_LOCK_WAIT_S=60
```

The root is the shared working directory every source conversation uses;
`start` and `resume` must use it. All provider processes for the same Bot and
Orca host must share one state directory. `rebuild` is refused: a source
conversation mapping is never silently replaced.

## Supported Source Contracts

The `botmux.remote-runner` v1 wire protocol does **not** carry chat, thread,
chat-type or Bot identity. It carries the botmux `sessionId` (`hello`,
`start`, `resume`) and, on `turn`, `trustedCaller` (`requestUserOpenId`,
`requestUserUnionId`, `requestLarkAppId`, `senderType`, `botOwner`).

Source-scoped mode therefore uses the two public host contracts that do
describe a source:

1. **`botmux interaction-context`** (trusted host IPC). The bridge runs
   `botmux interaction-context --bot <appId> --session <sessionId> [--actor <openId>]`
   and validates the documented response
   `{ok:true, schemaVersion:1, context:{larkAppId, sessionId, status, chatId,
   rootMessageId, scope, chatType, ownerOpenId, actorOpenId, canTalk, observedAt}}`.
   This is the authoritative classification: it reports the session's frozen
   `scope` (`chat` or `thread`), `chatType` (`group` or `p2p`), `chatId`,
   the thread `rootMessageId`, the owner and the actor's current `canTalk`.
   A non-`active` session, `canTalk:false`, a malformed or mismatched answer,
   or a documented refusal (`active_session_not_found`, `receiver_mismatch`,
   `interaction_origin_unavailable`, `interaction_actor_required`, IPC
   authorization failures) fails closed with `source_unresolved` or
   `source_mismatch`.
2. **Host-injected source env** for tool subprocesses, as documented by
   botmux: `BOTMUX_SESSION_ID`, `BOTMUX_LARK_APP_ID`, `BOTMUX_CHAT_ID`,
   `BOTMUX_CHAT_TYPE`, `BOTMUX_SESSION_SCOPE`, `BOTMUX_ROOT_MESSAGE_ID` and
   `BOTMUX_OWNER_OPEN_ID`. The bridge uses this snapshot only to corroborate a
   live interaction context, or when an ownerless group session cannot answer
   `interaction-context` without an actor yet (`interaction_actor_required` at
   `start`/`resume`). It is never authority for a turn: a source-scoped turn
   must carry a host-attested `trustedCaller.requestUserOpenId`, and the bridge
   re-queries the live API with that actor (`canTalk`) before anything is sent.
   A missing or malformed actor fails with `source_unresolved`; a contradictory
   context fails with `source_mismatch`. If the snapshot is incomplete the
   bridge names the missing field instead of guessing.

The bridge never classifies a source from prompt XML, chat titles, message
content or a newest-Item heuristic. A source that neither contract can
classify (for example a document, HTTP or headless session) fails closed.

## Classification And Keys

`classifySource` freezes one route per botmux session:

| Host context | Route | Key components (beyond environment, Bot, app) |
|---|---|---|
| `chatType=p2p` | `private` | `chatId` + `userId` (the p2p owner) |
| `chatType=group`, `scope=thread` | `topic` | `chatId` + `rootMessageId` |
| `chatType=group`, `scope=chat` | `group` | `chatId` |

Thread/topic scope wins over the ordinary group route; a p2p thread stays on
the private route. The canonical key also includes `ORCA_ENVIRONMENT`, the
configured Bot name and the Feishu application id, so different Bots,
applications and execution environments never share a conversation. The key
is hashed (`sha256`) before it is stored; raw Feishu identifiers are not
persisted. Orca chat titles are display-only (`BotMuxBridge source <kind>
<hash12>`) and are never used to derive a key.

Classification is frozen at trusted ingress. The first resolution persists the
key hash and route kind in the session state; a later resolution that produces
a different key fails closed with `source_mismatch` instead of moving the
request. Because the botmux session's `scope` is itself frozen, a Bot reply
that creates a thread does not move the ordinary group request to the topic
route; a later request that genuinely arrives in that thread is a new ingress
with its own topic route.

## Durable Source Bindings

`<stateDir>/source-bindings/<keyHash>.json` stores the mapping from a source
key hash to one Orca chat UUID, written atomically (temp file + rename, mode
0600). `<stateDir>/source-locks/` holds a per-key cross-process mutex
`source-<sha256(keyHash)>.flock` plus its separate durable reservation
`source-<sha256(keyHash)>.json`. The key is the 64-hex source key hash; the
mutex filename hashes that value again, matching the operation-lock derivation
below.

Resolution under the key lock:

1. An existing binding is verified against `orca bot chats --all`. A closed
   mapped chat is reopened with `orca bot chats open`; if it cannot be reopened
   or is missing, the start fails with `remote_gone` and no replacement chat is
   created. A chat id that disagrees with the session state fails with
   `state_mismatch`.
2. A persisted session `chatId` with no verified binding fails with
   `state_mismatch`. A chat title is display-only: it is never proof of source
   identity, and a matching title is never adopted in place of a binding.
3. An in-flight reservation records a phase. A `prepared` reservation only
   proves intent (no opening send was attempted), so it is cleared and creation
   proceeds. A `sending` reservation is reconciled only from the opening
   question's own Run-inbox receipt (`to` address of the opening message). A
   chat title never proves identity, so a missing or unreadable receipt fails
   `reconcile_failed` (ambiguous): nothing is recorded and no chat is created.
4. Otherwise the provider creates one Run and one opening question
   (`--chat new`, subject = the deterministic title), marks the reservation
   `sending` before the send, recovers the chat only from that opening
   question's Run-inbox receipt, renames it, and writes the binding before
   releasing the lock.

A lost opening reply keeps the reservation and replays with `--retry-request`;
concurrent starts for one key converge on a single binding. A mapped chat that
disappears, closes without a supported reopen, or cannot be proven by its
receipt is never deleted or replaced to make startup succeed. Existing per-session and
coordinator sessions are never migrated or rewritten: a persisted state without
the source route fails closed in source-scoped mode.

## Concurrency

The mutexes have separate, load-bearing jobs. Every mutex is a stable `.flock`
file; the matching `.json` file is a durable reservation and is never treated
as the mutex:

- **Source operation lock** — `source-locks/op-<sha256(keyHash)>.flock`. Acquired
  in `runBotChatTurn` before source-chat dispatch and held for the full source
  turn and handoff lifecycle, so a second provider for the same source cannot
  send or finish while the first turn or handoff is unsettled.
- **Source-binding lock** — `source-locks/source-<sha256(keyHash)>.flock`.
  Acquired in `ensureSourceChat` before reading the binding or its reservation;
  held through opening-send/receipt reconciliation and binding write. The
  matching `.json` reservation records `prepared`/`sending` creation intent.
- **Source-chat dispatch lock** — `coordinator-locks/chat-<sha256(lowercase chatId)>.flock`.
  Acquired by `acquireCoordinatorTurn` before reading the
  source chat reservation and sending a turn; held through the wait/final, or
  released before a cross-conversation handoff.
- **Target-handoff lock** — the same chat-lock path for the Item owner's chat,
  acquired in `ensureSourceHandoff` after releasing the source-chat lock and
  held through the handoff send, wait and correlated reply. Its `.json`
  reservation records the handoff subject/message id and survives local timeouts.
- **Coordinator title lock** — `coordinator-locks/title-<sha256(JSON.stringify([environment, botName, title]))>.flock`,
  acquired in `resolveCoordinatorChat` while
  resolving or creating a title-selected coordinator chat.

All of these locks use advisory `flock(2)` on a local file through `fs-ext`.
The kernel linearizes acquisition and releases the lock when the holder exits
or crashes. A restart acquires the mutex before inspecting the durable
reservation, then reconciles the exact opening/question/handoff receipt rather
than issuing a duplicate. Release unlocks and closes only the holder's file
descriptor; it never deletes, renames or steals a newer owner's lock. The
`.flock` file also contains diagnostic owner metadata (PID, host and random
token); that metadata is not used to reclaim ownership. Unknown liveness,
remote-host ownership and age are never treated as death.

Both the operation and coordinator mutexes use a bounded wait
(`ORCA_BRIDGE_SOURCE_LOCK_WAIT_S` or
`ORCA_BRIDGE_COORDINATOR_LOCK_WAIT_S`, default 60 seconds) and the same exact
recovery. A cross-conversation handoff releases the source-chat lock before
acquiring the owning chat's lock while keeping the source operation lock, so
reciprocal A-to-B and B-to-A handoffs cannot form a lock cycle and at most one
chat lock is held at a time. Different source keys do not share a global lock,
so independent sources run concurrently. The locks only serialize bridge
traffic; they do not make the Bot's workers or shared memory mutually
exclusive.

The native `fs-ext` addon is required eagerly in every target/mode (it is not
loaded lazily only for source-scoped routing). It must be built for the target
Node ABI; `npm ci`/`npm rebuild fs-ext` after changing Node versions is
required. The tested matrix is Node 20/22 on macOS and Linux; Windows and
network filesystems are not supported. See [deployment](deployment.md#native-lock-prerequisites).

### Legacy Lock Directories

Older bridge builds used `mkdir`-style `<base>.lock` directories for chat,
title, source and operation locks. Those directories have no kernel owner and
cannot be safely distinguished from a live old provider. The current binary
therefore never removes, renames or adopts them: if one is present, the
affected operation fails closed with `state_corrupt` and an explicit legacy
lock diagnostic. Old and new binaries must not run together against the same
state directory. Stop all old providers, confirm they are idle, and migrate or
use a fresh state directory before switching binaries. Durable `.json`
reservations are retained and are not deleted by this transition.

## Cross-Conversation Items

The Bot keeps every semantic resume/create/clarify decision after reading
permission-scoped native Items. The bridge never classifies by text similarity
and never creates, comments on, reassigns or closes Items.

For a deliverable the source chat's Bot binds the original question to a real
Item UID (existing `botmux-orca-bridge.coordinator-item.v1` message). The
bridge validates the Item through `orca bot item show <uid>` and also reads its
owning conversation (`item.chat.id`):

- **Same conversation**: the existing Item progress flow applies unchanged.
- **Another conversation**: the bridge does not accept the source chat's
  reply and does not let it execute for that Item. It verifies that the owning
  conversation is an open non-Home chat, checks the source and target privacy
  against bridge-owned source bindings before exposing any Item metadata,
  acquires that chat's lock, and sends
  a `--type handoff` question to `--to bot:<name> --chat <owning-chat>` from
  the same Run. The handoff body carries the original source request identity
  (`runId`, original `questionId`, `turnId`, `generation`, `requestTag`), the
  Item UID, and the executor links already recorded on the Item.
- The owning coordinator is instructed to read the Item, continue it, wait for
  or continue existing executors rather than start a competing equivalent
  worker, record milestones with the original source fields, and reply once
  with the result. The bridge relays that reply to the original source as its
  `final` and keeps publishing Item milestones to the original source only.
- A source-scoped chat whose Item belongs to another conversation sends only
  the structured Item bind and waits: it must not send a native
  chat-to-chat handoff, start/resume another executor, write the owner's
  milestones or send its own final. The bridge's `<botmux_source_handoff>` is
  the one public Bot/Item mail path for that source-scoped case and takes
  precedence over the generic public-mail delegation rule; the bundled
  coordination rules file and its hash are unchanged.
- The bridge reads the Item's **complete public event history** through the
  real pagination contract: `orca bot item show <uid> [--after <eventId>]`
  returns one oldest-first page of at most 50 events plus `nextCursor` and the
  Item's `lastEventId` (there is no `--limit` flag). The bridge follows
  `nextCursor` until the history ends, bounded to 40 pages / 2000 events, and
  fails closed (`read_failed`) on a missing, non-advancing, repeated or
  invalid cursor, a cursor that does not match the last event returned,
  duplicate events, an ownership change across pages, a missing creation
  (`made`) event, or a reported `lastEventId` that the read did not reach. The
  reported `lastEventId` is the Item's monotonic latest event: it may grow
  across pages but must never decrease or be dropped on a later page, and the
  combined read must reach the final reported latest (numeric event-id order,
  not lexicographic). It is required once the read implies a real Item history
  (any returned event, any followed `nextCursor`, or an explicit after cursor);
  only a genuine first empty read with no cursor and no known latest may omit
  it, and an empty after-cursor read is complete only when the known latest is
  at or behind the watermark. There is no 256-event snapshot cap; an Item with
  any number of pages is read fully.
- Before creating the first bridge handoff, the bridge inspects that complete
  history (including events at or before the bind cursor) for an existing
  `BOTMUX_ITEM_MILESTONE_V1` comment whose full request identity (`runId`,
  `questionId`, `turnId`, `generation`, `requestTag`, `botId`, `itemUid`, and
  the owning chat when reported) matches the bound Bot. Such a pre-bind pass
  (for example a native chat-to-chat handoff) means the work was already
  attempted outside the bridge, so the bridge refuses a second dispatch with
  `handoff_blocked` instead of sending another handoff. The match is evidence
  to refuse, never proof of success or a formal result; it adopts no unbound
  mail and matches no titles or free text. A complete well-formed envelope for
  another request, author or chat is unrelated and never blocks a valid
  request. A malformed, truncated or incomplete bound-bot envelope that names
  this exact request (`questionId`, `turnId` or `requestTag`) is uncertain
  evidence and also fails closed (`handoff_blocked`) rather than dispatching
  blind; arbitrary user/other-bot prose is never treated as a candidate.
- The fence is evaluated again after the bridge acquires the owning chat's
  lock and immediately before it records the target reservation and sends, so
  a same-request pass written while waiting for that lock blocks the second
  dispatch. Immediately before the reservation/send transition the bridge
  also re-runs the exact frozen source-binding assertion and cross-chat
  audience check with fresh registry reads (no cached initial authorization):
  a source or target binding deleted, made private, moved, corrupt or
  ambiguous during the lock wait or the asynchronous Item read fails closed
  (`source_mismatch` / `handoff_blocked` / `state_corrupt`) with no send and
  no new target reservation; a never-sent prepared attempt is discarded with
  the held mutex, while a possibly-sent tracked handoff is retained for
  recovery and foreign reservations are never cleared. The supported
  observation boundary is that final check: a native send performed outside
  the bridge after it cannot be serialized by this bridge, so no cross-API
  atomicity or universal exactly-once claim is made.
  A bridge handoff that is already prepared, sending or waiting keeps its own
  receipt reconciliation and is never reclassified as a pre-bind native
  execution; the tracked/inventory handoff identity, target chat, Item,
  subject, message and phase are validated before the fence is skipped, and a
  stale, corrupt or mismatched record neither bypasses the fence nor becomes a
  new send. Distinct request identities on the same Item may each execute.
- A `handoff_blocked` refusal is a definitive pre-send refusal: no bridge
  handoff was sent. The bridge clears only the exact source-chat reservation
  owned by that turn (full identity match) so a following source request is
  not permanently `busy`; the original turn stays refused (`turn_refused`, no
  question resend, no re-execution). If that exact reservation cannot be
  safely cleared (foreign/mismatched, unreadable or clear failure), the turn
  is kept and the failure is reported `ambiguous`, retryable, so the
  original-turn retry can retry the cleanup instead of claiming a clean
  refusal. A transient `read_failed` stays retryable with the turn waiting.
- The owning coordinator is also asked to check the Item's current events
  (paging through `nextCursor` when the history is longer) for an exact
  same-request milestone before executing a handoff and to reply with the
  existing result instead of repeating an already-recorded pass. This is
  model-level defense: it cannot deterministically prevent a native mail send
  made outside the bridge before any bridge evidence exists.
- A refusal is relayed as the final; a definitive send refusal
  (`handoff_unavailable`, `handoff_failed`, `handoff_blocked`) fails the turn
  without falling back to another conversation or worker. An unknown handoff
  send is reconciled from the Run inbox first. A lost receipt with a retry id
  replays the saved request with `--retry-request`; without one, the handoff is
  recorded `unresolved` and fails `handoff_failed` (`ambiguous`, not retryable)
  so a retry never sends a second handoff. The outstanding chat reservation is
  kept until the outcome is proven.
- An `unresolved` handoff is a durable quarantine: a new turn for that source
  is refused (`handoff_failed`, not retryable) without overwriting the pending
  turn, its recovery evidence or the target chat's reservation. Retrying the
  original turn reconciles from the Run inbox; a positive receipt settles the
  quarantine and finishes the turn once. Target-chat reservation recovery
  recognizes both `question` and `handoff` mail shapes, so a missing message id
  is never mistaken for non-delivery.
- If the Item read is denied, unavailable, malformed or fails ownership/cursor
  verification, source-scoped mode fails the turn with `read_failed` instead of
  accepting the source chat's own reply.

The bridge never borrows another conversation's identity, never resumes the
Item's worker directly, and never forces a stop. Genuine independent
implementation or review workers may still participate in one Item; the
boundary is "an equivalent worker for the same work when the Item already has
an executor". Busy or unknown executors require wait or clarification.

### Privacy Boundary

Each source request has its own binding, Item watermark and display channel,
so milestones and finals never leak into another source's progress. A
private-source request whose Item belongs to another conversation is refused
with `handoff_blocked` rather than moving private content into a shared chat,
and a group/topic request whose Item belongs to a private chat is refused the
same way. The target chat's privacy is taken from bridge-owned source bindings,
never from `item.chat.kind`; an unknown target privacy fails closed with
`handoff_blocked` before any Item title, status, handoff, milestone or final is
exposed.
Independent conversations do not isolate the Bot's own shared memory: the Bot
is still one Bot with one memory and its skills. Private content can only be
kept out of group/thread progress by the bridge's source-local display rules
and the Bot's own handling.

## Lifecycle

- `detach` stops the local wait and keeps the source chat, binding and Item.
- `reattach` re-verifies the mapped chat and resumes the saved Item watermark,
  handoff receipt and display prefix.
- `cancel` closes only that provider session when no local turn is active; it
  never closes the mapped chat, another source or a shared Item, and an active
  turn still yields a retryable `cancel_unsupported`.
- A turn timeout keeps the source question (or handoff) persisted; a retry
  waits again instead of sending a second question.
- Source-scoped native silence is accepted only after a correlated
  ended-without-answer notice triggers an exact proof: no formal reply, Item
  binding or handoff; a complete non-legacy empty Run task list; native
  `agent show`/`agent read` both `done` with a non-truncated transcript whose
  last user entry is the exact original question and whose last entry is
  assistant `NO_REPLY` with no pending work. The proof readers require a full
  Run inbox with a matching `count`, no cursor/`hasMore`/truncation marker and
  fewer rows than the requested limit, strict `agent show` places and strict
  `agent read` entries/tools; malformed, shortened, omitted or unreadable
  evidence fails closed. The settlement boundary is the start of the final
  observation pass: after an initial pass, the bridge re-reads the complete Run
  task list, native `agent show`/`agent read` evidence and then takes one
  strict full-inbox snapshot last, and the decision is synchronous after that
  snapshot. Every event that existed when the final pass started is observed by
  it. Events that arrive while the pass runs are observed only if they happen
  before the corresponding read; the inbox snapshot last still catches a formal
  reply, Item binding or handoff that arrives during the task/native reads.
  Task or native work that appears after its final task/native read and before
  the inbox snapshot, and any event arriving after the inbox snapshot, is
  outside the supported boundary. Orca exposes no atomic snapshot across these
  independent APIs and the bridge does not claim one. A formal reply always
  wins, including a literal `NO_REPLY` body. On success the bridge emits
  `BOTMUX_NOTHING_TO_SEND` through the normal final lifecycle and otherwise
  keeps waiting.
- `resume` re-verifies the source route and binding but emits a plain `ready`
  with no `recoveredTurn` for a source-scoped session and keeps the waiting
  `lastTurn`. The pinned botmux 3.86.0 host rejects `ready.recoveredTurn`
  unless `turn_recovery` is advertised and implemented; this bridge does not
  advertise it and cannot re-authorize the actor at resume. The host must
  re-submit the same turn with `trustedCaller`; that retry requires a live
  `canTalk` check and reuses the saved message/retry identity. Default
  per-session/coordinator modes keep their existing `recoveredTurn` contract.
- Any persisted source handoff is one canonical coordination entry until it is
  positively settled. A different turn is rejected (`handoff_failed`, ambiguous,
  non-retryable) without overwriting `lastTurn`, the retry id or the target
  reservation; the original turn's retry reconciles the inbox or replays the
  saved `--retry-request` exactly once. This applies equally to `sending` with a
  retry id, `sending` without one and `unresolved`; a definitive refusal clears
  the handoff and terminates the turn.
- Old chat reservations carry the original `runId`, `botName`, `generation`,
  `requestTag`, source `topic`, source key hash and frozen source route; the
  persisted request inventory and waiting `lastTurn` carry the same identity.
  Reconciliation compares the old question and native evidence against that
  complete persisted original identity, not against the new request or a newer
  session's identity; a run, generation, tag, topic or route mismatch, or a
  legacy reservation whose identity cannot be recovered from the persisted
  original request evidence, fails closed and leaves the reservation in place.
  A fresh source session may reconcile an old reservation only when the old
  reservation's exact identity matches the old Run evidence and the same source
  binding/chat is verified. A formal reply clears an old source-turn
  reservation only when its exact persisted identity (run, bot, generation,
  requestTag, topic, source key/kind, rules hash and root) matches this
  session's original request; otherwise the exact-identity reconciliation
  decides and fails closed. A target handoff reservation keeps its separate
  source-identity correlation and is not treated as a source-turn reservation.
- In source-scoped mode the bridge advertises the pinned host's optional
  `final_ack` capability. A terminal outcome is stored with its complete
  original identity in `pendingFinals` state before the chat reservation is
  cleared or the final event is emitted. The host accepts at most four
  `ready.pendingFinals` entries, so the bridge admits at most four
  unacknowledged outcomes: a fifth turn is refused (`busy`, retryable) before
  any question is dispatched, and an outcome is never evicted or truncated to
  make room. `ready` offers the oldest entries whose serialized UTF-8 form
  (including JSON escaping and the ready envelope) stays inside the host's
  four-megabyte line limit; anything left over stays retained and is offered
  after the next acknowledgement. A terminal outcome too large for that wire
  budget fails closed instead of being retained. A `final_ack` removes the
  outcome only for the exact original turn and clears a crash-left chat
  reservation and `lastTurn` only when every persisted identity field matches;
  a changed, foreign or legacy reservation is left in place. If the required
  lock cannot be taken the outcome is retained and the acknowledgement reports
  a retryable failure so the next `ready` re-offers it. Repeated, unknown or
  stale acknowledgements are idempotent, and another active turn is never
  disturbed. An exact original-turn retry with fresh host-attested actor/canTalk
  authority may replay the retained final without resending the question; a
  different turn or different content cannot receive it. This is bounded
  replay, not an atomic host transaction or exactly-once delivery: the host
  remains responsible for turn-identity deduplication.
- Ordinary live turns and ready-state `start` recovery re-check the verified
  source-to-chat binding. A deleted, changed or conflicting binding fails closed
  (`source_mismatch` or `state_corrupt`) before any question, handoff,
  progress/final relay or `ready` claim.

## What Is Not Proven

The fake Orca and fake botmux fixtures verify the bridge's protocol handling,
state machine and public CLI contract shapes. They do not prove a real Bot's
semantic Item routing, that a real Bot obeys the handoff instructions, or that
Feishu delivered any message. A live cutover needs a separately approved
deployment with a test Bot and source chats.
