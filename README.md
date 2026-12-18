# botmux-orca-bridge

A [botmux](https://github.com/deepcoldy/botmux) `remote-runner` v1 provider that runs each botmux session inside an [Orca](https://github.com/stablyai/orca) worktree and agent session on the same machine.

botmux keeps doing what it is good at: IM routing, groups and topics, per-user permissions, cards, attachments, approvals, streaming, identity and delivery receipts. Orca keeps owning projects, Git worktrees, chat and terminal sessions, and account policy. This bridge only translates the `botmux.remote-runner` protocol into public Orca CLI calls and maps state between the two. It contains no botmux code, no Orca code, and no IM SDK.

## Status

Early, same-host only. The provider implements the base capability set `start`, `resume`, `turn`, `detach`, `reattach` and `status`, plus `cancel` where a stop can be proven. See [Limitations](#limitations) before deploying.

## How it fits

```text
IM frontend (botmux)
        |
        | botmux.remote-runner v1 (JSONL over stdin/stdout)
        v
botmux-orca-provider (this repo; spawned by the botmux daemon)
        |
        | public orca CLI --json (same machine)
        v
Orca runtime
        +-- Orca-managed Git worktree
        +-- Orca chat or terminal session
        +-- paired Orca desktop and mobile clients
```

The provider listens on no port. stdout carries protocol lines only; logs go to stderr.

## Install

Requires Node.js 20 or newer and an Orca CLI on `PATH` (or named by `ORCA_BIN`).

```bash
npm install
npm run build
```

The executable entry point is `bin/botmux-orca-provider`, which runs the built `dist/index.js`.

## botmux configuration

Field names follow the botmux version you run; this is the shape the provider expects.

```json
{
  "cliId": "remote-runner",
  "backendType": "remote-runner",
  "cliPathOverride": "/abs/path/to/botmux-orca-bridge/bin/botmux-orca-provider",
  "remoteRunner": {
    "expectedProvider": "orca",
    "requiredCapabilities": ["start", "resume", "turn", "detach", "reattach", "status"]
  },
  "defaultWorkingDir": "/abs/path/to/repo",
  "env": {
    "ORCA_BRIDGE_AGENT": "codex",
    "ORCA_BRIDGE_SURFACE": "chat",
    "ORCA_BRIDGE_WORKTREE_MODE": "per-session"
  }
}
```

Add `"cancel"` to `requiredCapabilities` only when `ORCA_BRIDGE_SURFACE` is `terminal`. A chat surface does not advertise `cancel`, so a handshake that requires it fails closed instead of promising a stop the public Orca CLI cannot prove.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ORCA_BIN` | `orca` | Orca CLI path |
| `ORCA_ENVIRONMENT` | `local` | Only `local` is supported in this version |
| `ORCA_BRIDGE_STATE_DIR` | `~/.local/state/botmux-orca-bridge` | State directory (0700) |
| `ORCA_BRIDGE_AGENT` | `codex` | Orca agent id |
| `ORCA_BRIDGE_SURFACE` | `chat` | `chat` or `terminal` |
| `ORCA_BRIDGE_WORKTREE_MODE` | `per-session` | `per-session`, `existing` or `child` |
| `ORCA_BRIDGE_PARENT_WORKTREE` | none | Parent selector for `child` mode |
| `ORCA_BRIDGE_BASE_BRANCH` | none | Base ref for new worktrees |
| `ORCA_BRIDGE_WAIT_TIMEOUT_S` | `60` | One `orca agent wait` call, 1 to 600 seconds |
| `ORCA_BRIDGE_MAX_TURN_WAIT_S` | `1800` | Total turn budget before `turn_timeout`, 1 to 86400 seconds |
| `ORCA_BRIDGE_POLL_MS` | `1000` | Terminal idle polling interval |
| `ORCA_BRIDGE_DRAIN_TIMEOUT_S` | `12` | How long `detach` waits for an active turn |
| `ORCA_BRIDGE_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `ORCA_BRIDGE_CLI_TIMEOUT_MS` | `120000` | Per CLI call timeout |

## Behaviour

- `start` resolves `cwd` to an Orca project by longest path prefix, registers it when missing, then creates a per-session worktree with its agent (`per-session`), launches an agent in the existing workspace (`existing`), or creates a child worktree (`child`). The real `worktreeId`, path, branch and `launch.outcome.kind` are recorded before `ready` is sent. A chat request that Orca turns into a terminal is recorded as a terminal.
- `turn` persists the turn, acknowledges with `status: busy`, then sends once. A lost `agent send` reply is replayed with `--retry-request`; a lost launch reply with `--retry-launch`. The reply is read from the Orca transcript, never from a terminal screen. `shared`, `timed_out`, `unproven`, `fenced` and `refused` wait outcomes map to explicit failures.
- `cancel` closes the terminal and verifies `exited` through `orca terminal show`. It never deletes the worktree.
- `detach` waits up to the drain timeout for the active turn, keeps the Orca session, and reports `detached`. `reattach` verifies the worktree and session still exist and reports `ready` with the same generation.
- `resume` with `rebuild` advances the generation and creates a new worktree and session. `close-control` only rehydrates for `cancel` and refuses turns. A generation or lineage mismatch fails closed.
- State is one JSON file per botmux session, written atomically with mode 0600. It stores ids, generation and a bounded content hash, never prompts or credentials.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Tests run against `test/fixtures/fake-orca/orca.mjs`, a deterministic stand-in for the Orca CLI that records every call and can simulate a lost reply after the side effect. No test touches a real Orca runtime.

`npm run smoke` runs `scripts/live-smoke.mjs` against a real Orca on a throwaway repository. It is opt-in and never runs in CI; see [docs/deployment.md](docs/deployment.md).

## Limitations

- Same host only. The botmux daemon, this provider and the Orca runtime must run on one machine; cross-host relay is left for a later phase.
- `cancel` is only available for terminal sessions. Orca's public CLI has no verifiable stop for a chat turn, so chat sessions do not advertise it.
- Terminal replies come from the agent transcript. If a terminal agent has not reported a transcript to Orca, the turn fails with `no_reply` rather than guessing from the screen.
- A terminal agent may show an interactive notice (for example a CLI update prompt). Orca blocks the send until a person answers it once in Orca; the bridge reports `send_failed` with Orca's reason.
- Worktree cleanup belongs to Orca. The bridge never removes a worktree; use Orca or a documented cleanup command.
- Disable botmux's own `/repo wt` and `/tw` style flows for this bot so the two worktree lifecycles are not stacked.
- Optional capabilities such as `turn_steer`, `outbound_message`, `session_tool`, `terminal_screen`, `terminal_input`, `terminal_resize` and `final_ack` are not implemented and are not advertised.

## License

MIT
