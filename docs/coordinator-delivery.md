# Shared Bot coordinator

Set these variables on the existing provider to opt in:

```sh
ORCA_BRIDGE_TARGET=bot-chat
ORCA_BRIDGE_BOT=<bot-name>
ORCA_BRIDGE_BOT_CHAT_MODE=coordinator
ORCA_BRIDGE_COORDINATOR_CHAT_TITLE=BotMuxBridge
ORCA_BRIDGE_COORDINATOR_ROOT=/absolute/approved/working-directory
ORCA_BRIDGE_STATE_DIR=/absolute/independent/coordinator-state
```

Use exactly one of `ORCA_BRIDGE_COORDINATOR_CHAT_TITLE` or
`ORCA_BRIDGE_COORDINATOR_CHAT`. An explicit UUID must point to an existing
open non-Home chat; it is never reopened. A title matches the end of a non-Home
chat's title. The provider prefers a unique open match, otherwise tries to
reopen a unique closed match. If that fails and there is still no open match,
it creates a new chat. The bootstrap question carries no topic content. The
provider persists the resolved ID and does not silently replace it for an
existing session. `start` and `resume` must use the configured root; shared
sessions do not support `rebuild`.

Orca may create the chat with a sender prefix (for example, `your owner's agent:
BotMuxBridge`). In title mode the provider uses the public `orca chat rename`
on the verified, already-bound UUID to set the exact title. On a lost receipt
it reads the title on the next start/resume and retries only if needed. If the
Orca CLI/runtime cannot rename the chat, the provider logs the failure and
continues to use the same chat. Explicit UUID mode does not rename it.

All provider processes targeting the same chat must use the **same state
directory on the same machine**. A per-chat file lock serializes sends through
the formal reply. Different chat IDs can run in parallel. The lock wait is
bounded by `ORCA_BRIDGE_COORDINATOR_LOCK_WAIT_S` (default 60 seconds); a timeout
reports retryable `busy` without sending the queued question. After an
uncertain send, detach, or reply timeout, an outstanding request still reserves
the chat until its source Run proves a formal reply. These locks only govern
bridge traffic, not messages sent directly in Orca.

Locks and outstanding requests live under `coordinator-locks/` in the state
directory. The mutex is a stable `<kind>-<sha256(key)>.flock` file using the
same kernel-backed `fs-ext` `flock` protocol as source-scoped routing; the
matching `<kind>-<sha256(key)>.json` file is the durable reservation. The
kernel releases the mutex when a provider exits or crashes, while the
reservation remains for exact receipt reconciliation. Release never deletes or
renames the `.flock` file, and a contender acquires the mutex before reading
the reservation.

The same `CoordinatorLock` kernel-mutex protocol is used by the default
coordinator chat/title flows and by source-scoped binding, chat and handoff
paths; no directory-style lock is used by the current binary.

Older directory-style `<kind>-<sha256(key)>.lock` directories are never
removed, renamed or adopted: they have no kernel owner and may belong to a live
old provider. A new binary fails closed with `state_corrupt` and an explicit
legacy-lock diagnostic if one is present. Do not run old and new binaries
against the same state directory. Stop all old providers and use an explicit
idle-gated migration or a fresh state directory; keep the matching `.json`
reservation unless the original question is known to have settled or not been
sent.

Each topic has its own Run and request inventory. The provider includes the
[bundled coordination rules](../rules/bot-coordination.md) with each question
and shows only source-local requests and matching formal replies. For
multi-step deliverables, the Bot is instructed to check relevant native Items
and use the responsible chat, then cite the real Item in its reply. A folded
chat transcript is not an Item or proof of worker reuse. Brief replies do not
require an Item.

The Bot can send public milestones to the question's Run with an explicit
progress payload and the original question ID as the thread. The provider
validates the full inbox record, deduplicates progress across reattach and
still accepts only the original question's native formal reply as final.
Shared transcript tools and reasoning are not published: Orca's public chat
read does not prove which request owns a native tool call. A Bot can describe
a coarse activity in a milestone, but it is not a tool-call count. `cancel`
refuses an active local turn; otherwise it closes only that provider session.
It never closes the shared chat or clears another session's reservation.

## Item Progress

For a real deliverable, the Bot binds the original question to the selected
**Item UID**, owner Bot UUID and an event cursor it actually read. The binding
is a `status` message with schema
`botmux-orca-bridge.coordinator-item.v1`, addressed to the source Run and
threaded to its original question. The bridge also verifies chat, turn,
generation, nonce and Bot name. It then uses public `orca bot item show <UID>`
to check the actual Item owner and the observed baseline event. A numeric
Item number, chat equality or title similarity is never a binding.

The Item can have another responsible chat. The provider neither reparents
it nor creates/comments/closes Items. Each request persists its own binding,
event watermark and display receipts. While the question is pending, public
`item show <UID> --after <eventId>` reads new events (at most 256 per
snapshot) and rechecks the owner. It displays `事项 N · 标题` once per source
request, followed by Chinese status changes and the original public milestone
text. Event IDs remain internal cursor/deduplication keys, never display
prefixes; retries and reattach do not append the heading again. Existing
persisted state digests and cumulative display prefixes are preserved. On stable
botmux 3.86.0, ordinary `progress` events are terminal-only. Item updates also
use negotiated `turn_cot` **public summary** snapshots, which the host routes
through `thinking_update` to its visible native/process display. The host's
entry kind is named `thinking`, but the text is authorized public Item
status/milestones, never private reasoning or a fabricated tool/TODO count.
The provider does not misuse `turn_activity` or `turn_todos` for Item comments.
See [the exact stable-host contract](stable-host-display.md) for display gates.

Only a short native `commented` event with a verified owning Bot actor and a
`BOTMUX_ITEM_MILESTONE_V1` JSON envelope can be a milestone. The envelope
must match this question's Run, question ID, turn, nonce, generation and
Item UID. Only its one-line `text` field (up to 240 characters) is published.
All other comments, analysis, attachments and raw execution records are
omitted. Each event ID is processed once; old comments never become progress
on a follow-up. No new event means no invented milestone. Display is capped
at 32 updates per request, shared with its explicit Run-progress channel.

Unknown `--after` cursors may return an empty list; the CLI exposes no gap
proof in that result. A missing initial baseline, permission refusal,
conflicting binding or unverifiable owner produces a generic limitation
without exposing the Item's content. History gaps cannot be reconstructed.
The watcher stops at timeout/detach/final; reattach continues at its saved
watermark, restoring the cumulative public-summary prefix with the accepted
dispatch attempt. Item status and Needs you never substitute for the original
question's native formal final or human acceptance. A final is rechecked
after Item I/O before any buffered updates are published.

Rules ask the responsible executor/Bot to record real public milestones.
Prompt instructions, polling, fake-Orca tests and the card callback contract
do not prove real Bot compliance or Feishu delivery. The stable-host offline
consumer check uses the exact official tag, not an old candidate builder.
Owner verification must
check actual Item events and both topic cards.

For an upgrade from a shipped shared coordinator release (`52fc367` or `d88ef81`),
drain sends and waits before switching binaries. Keep the same selector,
working root and state directory. The provider accepts that release's known
rules digest on an otherwise unchanged binding and writes the new digest
after verifying the binding. Do not run old and new providers against the
same shared chat during the switch. Changed rules cannot safely replay a
saved send whose acceptance is still unknown; settle it before upgrading.
