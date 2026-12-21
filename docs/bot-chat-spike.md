# Bot-chat spike findings

Date: 2026-12-21

Environment: Orca CLI 1.4.316, one local test bot, and a throwaway Run. The
examples below redact concrete identifiers with placeholders; field names and
value types match the live output.

## Run creation and sending

`orca orchestration run-create --objective 'botmux bridge spike' --json`
returned:

```json
{"ok":true,"result":{"runId":"run_<id>","objective":"botmux bridge spike"}}
```

`orca orchestration send --to bot:<name> --chat new --type question --subject
'[bridge spike] reply with pong' --body '...' --run run_<id> --json` returned:

```json
{"ok":true,"result":{"messageId":"msg_<id>","next":"..."}}
```

The send result does not contain a chat id. The chat id must be recovered from
the question mail (`to`) or from `bot chats` by title.

## Reply mail shape

`orca orchestration check --run run_<id> --wait --timeout-ms 600000 --json`
returned the reply batch below. `check` does not include `to` or `handled` in
its normal JSON output:

```json
{
  "ok": true,
  "result": {
    "messages": [
      {
        "id": "msg_<reply>",
        "type": "status",
        "from": "orca_session_id:<chat-id>",
        "subject": "Re: [bridge spike] reply with pong",
        "body": "pong",
        "payload": {
          "requestId": "msg_<question>",
          "botAnswer": {
            "from": "<bot>",
            "answers": "your question",
            "next": "..."
          }
        }
      }
    ]
  }
}
```

`orca orchestration inbox --run run_<id> --json` is read-only and returned both
the question and the reply. It adds `to` and `handled`:

```json
{
  "ok": true,
  "result": {
    "messages": [
      {
        "id": "msg_<reply>",
        "type": "status",
        "from": "orca_session_id:<chat-id>",
        "to": "run:run_<id>",
        "subject": "Re: [bridge spike] reply with pong",
        "handled": false,
        "body": "pong",
        "payload": {"requestId": "msg_<question>"}
      },
      {
        "id": "msg_<question>",
        "type": "question",
        "from": "run:run_<id>",
        "to": "orca_session_id:<chat-id>",
        "subject": "[bridge spike] reply with pong",
        "handled": true,
        "body": "Spike for botmux-orca-bridge bot-chat mode. Reply with the single word pong."
      }
    ]
  }
}
```

`orca orchestration inbox --run run_<id> --full --json` adds `from_handle`,
`to_handle`, `thread_id`, `run_id`, `read`, `sequence`, `created_at` and
`delivered_at`. In that form `payload` is a JSON string. The reply's
`thread_id` is the original question message id, and its `from_handle` is
`orca_session_id:<chat-id>`.

### Correlation

The bot reply is a `status` mail. It correlates to the question through:

1. `payload.requestId` (or `payload.for` / `payload.replyTo`), which equals the
   question's `messageId`.
2. `thread_id` in the full inbox, which also equals the question's message id.
3. The reply `from` is `orca_session_id:<chat-id>` and the subject is
   `Re: <question subject>`.

The reply body is in `body`. It is not nested in `payload`.

### Sender handle matters

A reply is addressed to the sender handle. Sending from a terminal without
`--from` produced a reply addressed to the terminal handle; `check --run
run_<id>` returned no messages for it. Sending with
`--from run:run_<id>` produced a reply addressed to `run:run_<id>`, and
`check --run run_<id>` received it. The bridge therefore sends every bot
question with `--from run:<runId>`.

### One Run, multiple chats

One Run served two `--chat new` questions in different chats. Both replies
arrived in the same Run inbox and were distinguishable by
`payload.requestId` (the question message id) and `from` (the chat id). Two
separate `check --run` waits returned their respective replies. A single Run
is therefore safe for multiple chats as long as callers correlate by question
message id.

## Chat listing and reconciliation

`orca bot chats --bot <name> --json` returned:

```json
{
  "id": "<envelope-id>",
  "ok": true,
  "result": {
    "bot": "<name>",
    "chats": [
      {
        "id": "<chat-id>",
        "title": "your owner's agent: [bridge spike] reply with pong",
        "lastActivityAt": "<epoch-ms>",
        "lastAsked": "...",
        "lastSaid": null,
        "home": false,
        "self": false,
        "closed": false
      }
    ]
  },
  "_meta": {"runtimeId": "<runtime-id>"}
}
```

The chat id is a bare identifier. The title is the requested subject with a
sender prefix (`your owner's agent: ` in this spike), so title matching must
accept the exact subject or a title ending with it. `--all` includes closed
chats with `closed: true` and a `reason` field.

## Waiting and timeouts

`check --wait` writes keepalive JSON lines to stderr every 15 seconds while it
is blocked:

```json
{"_keepalive":true,"_heartbeat":true,"elapsedMs":15002,"deadlineMs":600000}
```

When the timeout expires, `check --wait` exits 0 with:

```json
{"ok":true,"result":{"messages":[],"timedOut":true}}
```

The bridge must treat `result.timedOut: true` as a wait timeout, keep the
question message id, and re-wait on retry rather than sending again.

## Unverified or deployment-sensitive points

- The bot's "Who can ask" policy was not exercised for Run mail. A Run is not
  an IM user, so this must be verified on the target bot before relying on it
  as an authorization boundary.
- `run-create` and `check --run` need a live Orca terminal identity. A bare
  process with no `ORCA_TERMINAL_HANDLE` could not infer a sender and received
  `no_active_sender_terminal`. Bot-chat mode therefore needs an Orca terminal
  context, and concurrent providers should not share one terminal handle.
- A dispatched worker whose active Dispatch belonged to a different Run was
  refused with `dispatch_run_mismatch` when it tried to send with `--run
  <other>`. The bridge must run as a normal terminal process, not as a worker
  bound to a different Run.
- The live `orca bot chats open <chat-id> --json` output shape was not captured;
  the adapter parses it tolerantly. `bot chats --all` is the verified source
  for whether a chat still exists.
