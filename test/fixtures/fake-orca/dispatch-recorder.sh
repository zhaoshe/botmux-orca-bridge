#!/bin/sh
# Test-only dispatch recorder. The bridge spawns this wrapper as ORCA_BIN.
# It records invocation start before Node boots or the fake acquires its world
# lock, closing the window a count/lock heuristic cannot see. Start/end records
# share the wrapper PID.
log_file="${FAKE_ORCA_DISPATCH_LOG:-}"
real_bin="${FAKE_ORCA_REAL_BIN:-}"
gate_file="${FAKE_ORCA_GATE_FILE:-}"
role="${ORCA_BRIDGE_DISPATCH_ROLE:-}"
if [ -z "$role" ]; then
  role="other"
  if [ "$1" = "agent" ] && [ "$2" = "read" ]; then role="agent-read"; fi
  if [ "$1" = "orchestration" ] && [ "$2" = "check" ]; then role="orch-check"; fi
  if [ "$1" = "orchestration" ] && [ "$2" = "inbox" ]; then role="orch-inbox"; fi
  if [ "$1" = "bot" ] && [ "$2" = "item" ]; then role="item-show"; fi
fi
if [ -n "$gate_file" ]; then
  while [ ! -e "$gate_file" ]; do sleep 0.01; done
fi
if [ -n "$log_file" ]; then
  printf '{"pid":%s,"phase":"start","role":"%s"}\n' "$$" "$role" >> "$log_file"
fi
node "$real_bin" "$@"
rc=$?
if [ -n "$log_file" ]; then
  printf '{"pid":%s,"phase":"end","role":"%s","rc":%s}\n' "$$" "$role" "$rc" >> "$log_file"
fi
exit "$rc"
