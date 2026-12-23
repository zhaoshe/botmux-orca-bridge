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
directory. A hard-killed provider can leave a `.lock` directory behind. Do not
remove it while any process could still hold it. Recover only after confirming
the owner is gone; keep its matching `.json` reservation unless the original
question is known to have settled or not been sent. Age alone is not proof.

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

For an upgrade from the original shared coordinator release (`52fc367`),
drain sends and waits before switching binaries. Keep the same selector,
working root and state directory. The provider accepts that release's known
rules digest on an otherwise unchanged binding and writes the new digest
after verifying the binding. Do not run old and new providers against the
same shared chat during the switch.
