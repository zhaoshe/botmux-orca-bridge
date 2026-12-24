# Deployment

## Same host

Run the botmux daemon, this provider and the Orca runtime on one machine. Creating worktrees, agent sessions, Runs and Bot chats needs the local Orca runtime context; a paired Orca desktop or phone on another machine can still view and resume the session through Orca's own pairing.

## Steps

1. Install Node.js 20 or 22 (the tested matrix; Linux CI covers both and macOS arm64 is tested locally) and confirm `orca --version` works from the botmux daemon's environment. Native builds for `fs-ext` require a C/C++ toolchain and Python: Xcode Command Line Tools on macOS, or `build-essential`/`python3` on Linux.
2. Install and build this repository: `npm ci && npm run build`. The `fs-ext` native addon is loaded eagerly in every target/mode, so verify it loads with the target Node binary (`node -e "require('fs-ext')"`).
3. Point `cliPathOverride` at `bin/botmux-orca-provider` and set `remoteRunner.expectedProvider` to `orca`.
4. Choose a target. `ORCA_BRIDGE_TARGET` defaults to `agent`. Set it to `bot-chat` and set `ORCA_BRIDGE_BOT` to the Orca Bot name to map sessions to Bot chats instead.
5. For the agent target, choose a surface. `chat` is the default. Use `terminal` only when you need `cancel`.
6. Start with a dedicated botmux bot and IM app so development traffic never competes with a production long connection.

## Native Lock Prerequisites

The bridge uses advisory `flock(2)` locks through the native `fs-ext` package
for source-scoped, coordinator and default bot-chat operations. The package is
built for the exact Node ABI; an addon built under one Node version must not be
loaded by another. After changing Node versions, run `npm ci` (or
`npm rebuild fs-ext`) with the target Node before starting the provider.
Do not copy or ship a macOS `.node` binary as a portable artifact; `npm pack`
contains no compiled addon and each target host must build it for its own
platform, CPU and Node ABI.

The tested matrix is Node 20/22 on macOS and Linux. Windows and network/shared
filesystems are not supported; the lock guarantee is advisory and relies on
all participating bridge processes using the same local state directory and
the same kernel filesystem semantics. Keep the state directory local and
private.

Old bridge versions used directory-style `.lock` paths. Do not run old and new
providers against the same state directory. Stop all old providers, confirm
they are idle, and use an explicit idle-gated migration or a fresh state
directory before switching binaries. The new binary never removes or adopts a
legacy `.lock` directory; it fails closed and preserves durable `.json`
reservations for reconciliation.

## Bot-chat target

```json
{
  "env": {
    "ORCA_BRIDGE_TARGET": "bot-chat",
    "ORCA_BRIDGE_BOT": "<bot-name>"
  }
}
```

The bot-chat target advertises `cancel`, so you can include it in
`remoteRunner.requiredCapabilities`. Cancellation only closes idle bridge sessions.

### Terminal identity

`orca orchestration run-create` and `check --run` require a live Orca terminal
identity. Start the provider from an Orca-managed terminal, or otherwise make
sure it inherits a valid `ORCA_TERMINAL_HANDLE`. A bare process without one
fails with `no_active_sender_terminal`, and a dispatched worker whose active
Dispatch belongs to another Run is refused with `dispatch_run_mismatch` when it
tries to use a different `--run`.

Give each concurrent provider its own terminal identity. The Run is bound to
the terminal that created it; sharing one terminal across many independent
providers makes mailbox ownership ambiguous. The provider sends bot questions
with `--from run:<runId>` so replies land in the Run inbox rather than the
terminal mailbox.

### Identity and permission boundary

Bot-chat mode makes the bridge a privilege channel:

- Botmux's `allowedUsers` is the only admission gate on the IM side. Do not
  expose this provider to a bot or group whose users are not intended to reach
  the configured Orca Bot.
- Verify the configured Bot's "Who can ask" behaviour for Run mail before
  deployment. A Run is not an IM user, so the bridge cannot assume the Bot's
  human-chat permission rules also gate orchestration mail.
- The bridge prefixes each turn with the host-attested `trustedCaller`
  identity, for example `[botmux IM sender (untrusted): user <open-id>]`, or
  `unknown` when botmux provides no identity. Treat that prefix as untrusted
  input in the Bot's SOUL/skills; it is not an authorization decision and the
  bridge does not store it.
- Botmux's normal permission checks, approvals and delivery receipts still
  apply to the IM side. The Bot's own "task closure requires human
  confirmation" rules still apply in Orca.

### Worktrees and lifecycle

- The Bot owns worktrees, workers and their cleanup in this mode. The bridge
  does not call repo, worktree or agent APIs and never creates or removes a
  worktree.
- Disable botmux's own `/repo wt` and `/tw` style flows for this bot so the two
  worktree lifecycles do not stack.
- `detach` keeps the Bot chat and stops the local wait. `reattach` verifies the
  chat through `bot chats --all` and returns the same generation. `rebuild`
  creates a new chat in the same Run and advances the generation; the old chat
  remains in Orca as history.
- `cancel` leaves the Orca chat intact. An active turn or unavailable turn
  state is a retryable failure. Wait for the turn to finish or intervene in
  Orca before retrying.

The live CLI shapes and caveats that informed this section are recorded in
[docs/bot-chat-spike.md](bot-chat-spike.md).

## Source-scoped routing

To give each Feishu group, topic/thread and private user its own Orca
conversation, set:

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

- All providers for the same Bot and Orca host must share one state directory
  and working root. The state directory must be explicit (not the default).
- The provider needs the public `botmux` CLI on `PATH` (or named by
  `ORCA_BRIDGE_BOTMUX_BIN`) and access to the botmux daemon IPC, because the
  source classification comes from `botmux interaction-context`. It also reads
  the documented host source env (`BOTMUX_*`) injected by botmux. If neither
  can establish the source, start fails closed with `source_unresolved`.
- `ORCA_BRIDGE_SOURCE_LOCK_WAIT_S` bounds the per-source and per-chat lock wait
  (default 60 seconds).
- Source-binding, source-chat and target-handoff mutexes are stable `.flock`
  files under `source-locks/` and `coordinator-locks/`; their matching `.json`
  files are durable reservations. A provider crash releases the kernel mutex
  and leaves the reservation for exact receipt reconciliation on restart.
- Existing per-session or coordinator state is not migrated; a session created
  in another mode fails closed in source-scoped mode. Deploy it on a fresh
  state directory and a test Bot before a production cutover.
- See [docs/source-scoped-routing.md](source-scoped-routing.md) for the exact
  keys, handoff and privacy boundaries.

## Worktree modes

These modes apply to the default `agent` target only. The `bot-chat` target
does not use them; the Bot decides how to create and own worktrees.

- `per-session` (default): every botmux session gets its own Orca worktree and agent. Use this for Git repositories.
- `existing`: launch the agent in the workspace that contains `cwd` without creating a worktree. Use this for folder projects or shared checkouts.
- `child`: create a child worktree under `ORCA_BRIDGE_PARENT_WORKTREE`.

## Cleanup

In agent mode the bridge never deletes a worktree. Orca owns that decision;
remove test worktrees from Orca or with `orca worktree rm` once nothing
references them. In bot-chat mode the Bot owns that decision and the bridge
does not remove anything.

## Live smoke

`npm run smoke` creates a throwaway Git repository under a temporary directory, registers it with Orca, creates a worktree, launches an agent, sends one prompt, reads the reply, exercises cancel when the surface is `terminal`, and removes the worktree it created. It needs a real Orca runtime and consumes agent quota, so it never runs in CI. Pass `ORCA_BRIDGE_SURFACE=terminal` to cover the cancel path.

The smoke script covers the agent target. The bot-chat target was validated
with the live spike in [docs/bot-chat-spike.md](bot-chat-spike.md) and is
covered by the fake-Orca integration tests; there is no destructive bot-chat
smoke.

The terminal path has one precondition: the agent CLI may show an interactive notice, and Orca refuses to answer it on an agent's behalf (`agent_prompt_blocked`). On the development machine that notice was the Codex CLI update prompt (`0.177.4 → 0.179.0`), not a folder trust prompt; choosing "Skip until next version" once, or setting `check_for_update_on_startup = false` for the run, removes it. The chat path has no such prompt.

`ORCA_SMOKE_TRUST=1` adds and removes a temporary `[projects]` trust entry and restores the file byte for byte, but it does not remove the update notice. `ORCA_SMOKE_WORKTREE=id:<worktree>` reuses a worktree whose terminal a person has already cleared, so the terminal turn can be rerun without creating a new worktree. A terminal agent reports its session id to Orca only after its first turn, so the bridge polls `agent list` for it before reading the transcript.

The smoke hides its temporary repository when it finishes. Orca keeps the worktree entries of a repository whose folder was deleted, and the public CLI cannot remove those, so stale `smoke-*` entries can be cleared from the Orca sidebar.

## Operational notes

- State lives in `ORCA_BRIDGE_STATE_DIR`. Back it up together with the botmux session store; without it a `resume` fails closed.
- Logs are JSON lines on stderr. Raise `ORCA_BRIDGE_LOG_LEVEL=debug` to see every Orca CLI call with prompt text redacted.
- `ORCA_BRIDGE_WAIT_TIMEOUT_S` is the length of one `orca agent wait` or `orca orchestration check --wait` call; `ORCA_BRIDGE_MAX_TURN_WAIT_S` bounds the whole turn.
- `check --wait` emits keepalive JSON lines on stderr every 15 seconds. The provider treats `result.timedOut: true` as a wait timeout and keeps the question message id for a retry, so raise `ORCA_BRIDGE_MAX_TURN_WAIT_S` for long Bot turns instead of resending.
- In bot-chat mode, `run-create` and `check --run` are tied to the provider's live terminal identity. If Orca restarts or the terminal is replaced, reattach may fail closed with `consumer_fenced` or `remote_gone`; inspect the Run and chat before starting again.
