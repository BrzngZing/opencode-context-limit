# Changelog

All notable changes to this project are documented here.

## 1.1.1

- Pending compaction timeout no longer drops the request blindly: after `PENDING_TIMEOUT_MS` the plugin checks the session's `time.busy` / `time.idle` and its compaction messages. A compaction still waiting behind a busy turn or running keeps its pending state; one already completed/failed is reconciled instead of re-requested. Verification errors keep waiting rather than risk a duplicate.
- Compaction requests now pass `delivery: "queue"` (server and GUI) so they run at the next step boundary in order.
- Event handling is dispatched concurrently; per-session guards keep compaction evaluation serialized, so slow handlers no longer block `session.compaction.ended` or `session.metadata.updated`.
- Polling reduced from every 15s to every 60s. While the event stream is healthy only cached state is evaluated; transcript reads happen only in fallback mode and only when the session's `updated` / `busy` / `idle` / revert fingerprint changed. Cached state for sessions that left the list is pruned.
- Failed compactions retry with exponential backoff (60s, 120s, 240s) and pause after 3 consecutive failures until the next turn starts (`session.execution.started`) or the limit is changed.
- GUI: resolves sessions on other connected servers via `Sessions.List({ server: "*" })` and `Sessions.Get(id, serverId)`; redraws on `Models.Changed`; shows `…` while metadata is loading/failed instead of a misleading `/auto` and keeps the last confirmed value; debounces "Compact now" while the request is in flight; ignores metadata-event fallbacks while a compaction is already pending.
- GUI manifest contract lowered from `1.22` to `1.14` (uses `{ server: "*" }` instead of `allServers`, added in 1.22), broadening compatibility with earlier 2.6.x hosts.
- `/context-limit` replies and description are bilingual (English + Chinese).
- Added `test/plugin.test.js` (Bun tests for server and GUI logic): `bun test`.

## 1.1.0

- Rewrote the desktop GUI part as a Rune plugin (`gui/plugin.toml`, API contract `1.22`, entry `gui/init.js`) because OpenCode Desktop no longer loads legacy Electron `.cjs` bundles built with `@opencode/plugin/gui`. The server ignored `gui-experimental.cjs` and logged a warning on every load.
- `package.json` now points `./gui-experimental` at `./gui/plugin.toml`, ships the `gui/` folder and declares `@opencode/plugin` as a dependency.
- The GUI part declares the `server-write` capability: reads the session limit through the cached `GET /api/session/{id}` resource (`Server.Resource`), writes metadata with `PATCH /api/session/{id}` and requests compaction with `POST /api/session/{id}/compact` via `Server.RequestAsync`.
- Usage and model window come from the desktop services (`Sessions.Get` → `usage`, `Models.Get` → `contextLimit`), matching the context ring and respecting `providerId` / `modelId` and their `usage*` fallbacks.
- Pill state refreshes on `Sessions.Changed`, `Server.Connected` and the `session.metadata.updated` / `session.usage.updated` server events.
- Replaced `ctx.dialogs` / `ctx.toast` / `ctx.sessions` / `ctx.add` with the `Dialog`, `Toast`, `Sessions` services and `ctx.AddComposerPill` / `ctx.AddCommand`; command and pill strings are localized through `locales/en.json` and `locales/zh.json`.
- Server part (`server.ts`) unchanged: verified event names, payloads, session metadata and command registration against the OpenCode 2.6.6 OpenAPI schema.

## 1.0.0

- Per-session context limit stored in `session.metadata["context-limit"]`.
- Desktop composer pill with presets, custom values, and immediate compaction.
- `/context-limit` command with `debug` diagnostics.
- Usage matches the desktop context ring: `input + output + reasoning + cache.read + cache.write`.
- Guards against duplicate compaction requests per step and per execution.
- Polling fallback and event-stream reconnection for missed events.
- GUI and server clamp values to the same range so the stored value is the enforced value.
