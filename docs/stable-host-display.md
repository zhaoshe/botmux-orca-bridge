# Stable Host Display Contract

The verified official host release is **botmux v3.86.0**:

- Source tag: `v3.86.0`, commit `0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98`.
- Official `botmux-linux-x64` asset SHA-256:
  `4eb6062cbd7945559e55e9155bc0b56c7dce193d8eda28125f92608cce5a1103`.
- Its embedded runtime build ID:
  `69ce37a2c9d8a6ed0c7481916f76fb9bc9572a76ddbb90657dc0ec5c02148506`.

These identities were checked against the public release metadata and the
running host. No production mailbox or new IM request was used for the check.

## Consumer Path

The stable [protocol and backend](https://github.com/deepcoldy/botmux/tree/0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98/src/adapters/backend)
parse ordinary `progress`, fence it by the accepted turn, normalize terminal
newlines, and call **only `onData`**. An older candidate's
`botmux_remote_progress` card field does not demonstrate this host consumer.

For validated Item updates, the bridge additionally emits an append-only
`turn_cot` snapshot with `{kind:"thinking", id, text}` entries. In this
protocol `thinking` is the public provider-summary variant; it does not mean
the bridge may publish private reasoning. No `tool_call` or tool count is
manufactured for Item states or comments.

The stable backend requires negotiated `turn_cot`, the accepted turn ID,
exact dispatch attempt and a strictly extending, unchanged snapshot prefix.
The [worker](https://github.com/deepcoldy/botmux/blob/0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98/src/worker.ts)
then converts that public summary to `thinking_update` IPC with the source
session and attempt. The daemon's
[display consumer](https://github.com/deepcoldy/botmux/blob/0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98/src/core/worker-pool.ts)
routes it to native CoT or unified in-card process activity. The native
[event assembler](https://github.com/deepcoldy/botmux/blob/0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98/src/im/lark/cot-message.ts)
produces `REASONING_MESSAGE_CONTENT` for these public text nodes.

Visible output still depends on host display policy and Feishu support:
legacy `cotEnabled` and `cotShowThinking` default on, but explicit disabling,
per-chat `/cot off`, private/silent turns, or a native API failure can omit
the display. Unified mode has separate native/process settings. The bridge
does not override those settings or turn a display failure into a final.

## Offline Verification

```sh
npm run test:stable-host -- /absolute/path/to/official/botmux-checkout
```

The verifier requires the exact tag/commit and compares the selected source
files to Git. It evaluates their parser and backend consumer methods, the
actual worker callback, daemon display branch and native event assembler **in memory**, replaying
captured events from two real bridge processes using fake Orca. It starts no
host daemon and makes no HTTP calls. Runtime/session wiring and the native
append transport are synthetic.

It checks the terminal-only negative control, visible public-summary IPC and
native event representation, unchanged append prefixes, wrong topic/attempt,
duplicate snapshots, and final-before-late-summary. This is stronger than
injecting text directly into a card builder, but is still **offline evidence**:
it does not prove a real Feishu message was created or rendered. Live owner
acceptance must inspect both topic displays and the actual Item events after
a separately authorized deployment.
