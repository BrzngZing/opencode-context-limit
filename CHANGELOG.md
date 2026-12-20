# Changelog

All notable changes to this project are documented here.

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
