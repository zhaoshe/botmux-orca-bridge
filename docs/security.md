# Security

## Trust boundaries

The provider trusts two parties: the botmux daemon on stdin and the local Orca runtime through its CLI. It opens no ports and makes no network requests of its own.

## What is stored

State files hold Orca identifiers, a generation counter, a worktree path and a bounded SHA-256 prefix of the last prompt. They never hold prompt bodies, replies, tokens or cookies. Files are written with mode 0600 inside a 0700 directory.

## What is logged

Logs go to stderr as JSON lines. Prompt text passed to `--prompt` or `--text` is replaced by its length before logging.

## Fail-closed rules

- Unknown command types, malformed lines and oversized lines are rejected; a valid `requestId` receives a `failure`.
- A `resume` whose generation or lineage differs from the persisted state is refused.
- A turn whose outcome cannot be attributed (`shared`, `unproven`) ends in `ambiguous`, never in a fabricated `final`.
- A chat `cancel` is refused because no public Orca CLI can prove the stop.
- A terminal `cancel` is only reported `closed` after `orca terminal show` reports `exited`.

## Deployment guidance

- Run the provider as the same unprivileged user that runs Orca; it needs no elevated rights.
- Keep `ORCA_BRIDGE_STATE_DIR` out of shared locations.
- Do not put credentials in the botmux `env` block; the provider does not need any.
- Disable botmux's own worktree commands for this bot to avoid two owners for one worktree.
