# Changelog

All notable changes to this project are documented here.

## 1.0.0

- Per-session context limit stored in `session.metadata["context-limit"]`.
- Desktop composer pill with presets, custom values, and immediate compaction.
- `/context-limit` command with `debug` diagnostics.
- Usage matches the desktop context ring: `input + output + reasoning + cache.read + cache.write`.
- Guards against duplicate compaction requests per step and per execution.
- Polling fallback and event-stream reconnection for missed events.
- GUI and server clamp values to the same range so the stored value is the enforced value.
