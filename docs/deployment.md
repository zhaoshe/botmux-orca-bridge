# Deployment

## Same host

Run the botmux daemon, this provider and the Orca runtime on one machine. Creating worktrees and sessions needs the local Orca runtime context; a paired Orca desktop or phone on another machine can still view and resume the session through Orca's own pairing.

## Steps

1. Install Node.js 20 or newer and confirm `orca --version` works from the botmux daemon's environment.
2. Build this repository: `npm install && npm run build`.
3. Point `cliPathOverride` at `bin/botmux-orca-provider` and set `remoteRunner.expectedProvider` to `orca`.
4. Choose a surface. `chat` is the default. Use `terminal` only when you need `cancel`.
5. Start with a dedicated botmux bot and IM app so development traffic never competes with a production long connection.

## Worktree modes

- `per-session` (default): every botmux session gets its own Orca worktree and agent. Use this for Git repositories.
- `existing`: launch the agent in the workspace that contains `cwd` without creating a worktree. Use this for folder projects or shared checkouts.
- `child`: create a child worktree under `ORCA_BRIDGE_PARENT_WORKTREE`.

## Cleanup

The bridge never deletes a worktree. Orca owns that decision; remove test worktrees from Orca or with `orca worktree rm` once nothing references them.

## Live smoke

`npm run smoke` creates a throwaway Git repository under a temporary directory, registers it with Orca, creates a worktree, launches an agent, sends one prompt, reads the reply, exercises cancel when the surface is `terminal`, and removes the worktree it created. It needs a real Orca runtime and consumes agent quota, so it never runs in CI. Pass `ORCA_BRIDGE_SURFACE=terminal` to cover the cancel path.

The terminal path has one precondition: the agent CLI may show an interactive notice, and Orca refuses to answer it on an agent's behalf (`agent_prompt_blocked`). On the development machine that notice was the Codex CLI update prompt (`0.177.4 → 0.179.0`), not a folder trust prompt; choosing "Skip until next version" once, or setting `check_for_update_on_startup = false` for the run, removes it. The chat path has no such prompt.

`ORCA_SMOKE_TRUST=1` adds and removes a temporary `[projects]` trust entry and restores the file byte for byte, but it does not remove the update notice. `ORCA_SMOKE_WORKTREE=id:<worktree>` reuses a worktree whose terminal a person has already cleared, so the terminal turn can be rerun without creating a new worktree. A terminal agent reports its session id to Orca only after its first turn, so the bridge polls `agent list` for it before reading the transcript.

The smoke hides its temporary repository when it finishes. Orca keeps the worktree entries of a repository whose folder was deleted, and the public CLI cannot remove those, so stale `smoke-*` entries can be cleared from the Orca sidebar.

## Operational notes

- State lives in `ORCA_BRIDGE_STATE_DIR`. Back it up together with the botmux session store; without it a `resume` fails closed.
- Logs are JSON lines on stderr. Raise `ORCA_BRIDGE_LOG_LEVEL=debug` to see every Orca CLI call with prompt text redacted.
- `ORCA_BRIDGE_WAIT_TIMEOUT_S` is the length of one `orca agent wait` call; `ORCA_BRIDGE_MAX_TURN_WAIT_S` bounds the whole turn.
