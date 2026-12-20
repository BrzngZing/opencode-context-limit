# OpenCode Context Limit

[中文说明](#中文说明) · [English](#english)

Per-session context limit and compaction-threshold control for [OpenCode](https://opencode.ai).

在 OpenCode 中按会话设置「上下文上限」，即触发会话压缩（compaction）的 token 阈值。

---

## English

### Features

- **Per-session limit** — the value is stored in `session.metadata["context-limit"]`, so it follows one session only and is shared by the server, the desktop UI and the slash command.
- **Composer pill** — the session bar shows `Context 42k/64k`, or `Context 42k/auto` when no override is set. Click it to pick a preset, enter a custom value, or compact immediately.
- **Slash command** — `/context-limit 64k`, `/context-limit auto`, `/context-limit` to inspect, `/context-limit debug` for diagnostics.
- **Same accounting as the desktop context ring** — triggers on `input + output + reasoning + cache.read + cache.write` from the latest provider-reported step.
- **Duplicate-safe** — at most one compaction request per assistant step and per execution; stale usage after a compaction cannot retrigger. A pending request is checked against the session's busy state and compaction messages before it is considered lost, so long tool calls never queue a second compaction.
- **Quiet while idle** — step usage comes from server events; polling is only a reconciliation fallback and avoids re-reading transcripts for unchanged sessions. Failed compactions back off (60s / 120s / 240s) and pause after 3 attempts until the next turn or a limit change.

### Requirements

- OpenCode **V2** (server plugins use the `Plugin.define` API; V1 plugins no longer load).
- OpenCode Desktop **2.6.6 or newer** for the composer pill. The GUI part is a Rune plugin (`gui/plugin.toml`, API contract `1.14`, so it also works on hosts before contract 1.22); the legacy `gui-experimental.cjs` Electron bundle was removed because Desktop no longer loads it.
- The GUI part declares the `server-write` capability (read/write session metadata and request compaction). Desktop asks you to approve the plugin's provenance and capabilities the first time it loads, and again after any file in the plugin changes.

### Installation

Install with the OpenCode CLI:

```bash
opencode plugin add github:BrzngZing/opencode-context-limit
```

To follow the `main` branch and receive updates automatically:

```bash
opencode plugin add github:BrzngZing/opencode-context-limit#main
```

Or clone it manually into the OpenCode plugins directory:

```bash
git clone https://github.com/BrzngZing/opencode-context-limit.git \
  ~/.config/opencode/plugins/opencode-context-limit
```

On Windows the default location is `%USERPROFILE%\.config\opencode\plugins\opencode-context-limit`.

OpenCode auto-discovers plugins in that folder. If you keep plugins elsewhere, add the path to `plugins` in `opencode.json`:

```json
{
  "plugins": ["./plugins/opencode-context-limit"]
}
```

The server part and the slash command load immediately. The desktop part is a Rune plugin under `gui/`; after installing or updating files, approve it and reload it in OpenCode Desktop (**Settings → Extensions → Plugins**). To try the plugin folder without installing it, run `opencode-desktop --plugin-dir <path-to>/gui`; `opencode-desktop --plugin-index` prints every loaded plugin, its state and its contributions.

### Usage

| Action | Command |
| --- | --- |
| Set a fixed limit | `/context-limit 200k`, `/context-limit 64000` |
| Restore the model default | `/context-limit auto` |
| Inspect the current value | `/context-limit` |
| Diagnostics | `/context-limit debug` |

Values accept `64000`, `64k`, `0.5m`, `6.4万`. The lower bound is 16k (or half the model window for small models); values above the model's `limit.context` are clamped.

### How it works

- The limit lives in `session.metadata["context-limit"] = { tokens }`. The GUI and the server read and write the same field, so every client stays in sync.
- The GUI shows usage from the desktop session state (`Sessions.Get`, the same numbers as the context ring) and reads the stored limit through the cached server resource `GET /api/session/{id}` (Desktop's GUI `Session` object has no `metadata` field). Sessions on other connected servers are resolved through `Sessions.List({ server: "*" })`. Writes go through `PATCH /api/session/{id}`, compaction through `POST /api/session/{id}/compact`; both carry `delivery: "queue"` for compaction so it runs at the next step boundary in order.
- While the first metadata read is loading or failed the pill shows `…` instead of a misleading `/auto`; it falls back to the last confirmed value and refreshes when `Models.Changed` or a server event arrives. "Compact now" is debounced until the request returns.
- The plugin listens for `session.step.ended` / `session.step.failed` and compares the step's reported usage with the limit. Events are dispatched concurrently (per-session guards keep evaluations serialized), so a slow read cannot block `session.compaction.ended`. Once usage reaches the limit, it calls `session.compact({ sessionID, delivery: "queue" })`.
- Changing the limit re-evaluates immediately: if the current context already exceeds the new value, a compaction is requested right away.
- Polling runs once a minute as a safety net. It only reads a transcript when the event stream is unhealthy and the session's `updated` / `busy` / `idle` fingerprint changed; otherwise it evaluates cached state. Cached state for sessions that left the session list is pruned.
- The palette command is published as `opencode-context-limit.set-limit`; the slash command `/context-limit` is registered by the server part. Slash command replies and the command description are bilingual (English + Chinese) because server plugins have no access to the desktop locale service.
- Compaction itself is performed by OpenCode; `compaction.keep.tokens` (about 15k by default) is preserved as recent context.
- Session metadata is updated with a read-modify-write `PATCH`; a concurrent writer changing *another* metadata key at the same moment can race. The plugin re-reads immediately before patching and documents the limitation rather than overwriting keys it knows about.

### Notes

- If the limit is close to or above the model window, OpenCode's built-in auto-compaction may fire first. This plugin does not suppress it.
- A compaction resets context usage, so a very small limit (for example 32k) will compact frequently by design.

### Files

```
opencode-context-limit/
├── .editorconfig           shared formatting rules
├── package.json            plugin metadata and part exports
├── server.ts               server: event loop, compaction trigger, /context-limit
├── gui/                    desktop Rune plugin (GUI part)
│   ├── plugin.toml         plugin manifest (contract 1.14, server-write capability)
│   ├── init.js             composer pill + palette command
│   └── locales/            en.json, zh.json
├── test/plugin.test.js     Bun tests for the server and GUI logic
├── CHANGELOG.md
├── LICENSE
└── README.md
```

Run the tests with [Bun](https://bun.sh): `bun test`.

### License

MIT © BrzngZing

---

## 中文说明

### 功能

- **按会话生效** — 上限保存在 `session.metadata["context-limit"]`，只影响当前会话，服务端、桌面 UI 和斜杠命令共享同一份状态。
- **输入栏胶囊** — 会话栏显示 `上下文 42k/64k`；未设置时显示 `上下文 42k/自动`。点击可选择预设值、输入自定义值或立即压缩。
- **斜杠命令** — `/context-limit 64k` 设置、`/context-limit auto` 恢复自动、`/context-limit` 查看、`/context-limit debug` 诊断。
- **与桌面端上下文环一致** — 使用最新一步 provider 上报的 `input + output + reasoning + cache.read + cache.write` 计算用量。
- **不会重复压缩** — 每个 assistant 步骤、每次执行最多请求一次压缩；压缩后的旧用量不会再次触发。请求超时后会先核对会话是否仍在忙碌或已有压缩消息，再判断事件是否丢失，因此长时间工具调用不会重复排队压缩。
- **空闲时低开销** — 步骤用量优先来自服务端事件；轮询只作为兜底，且不会对未变化的会话重复读取完整消息记录。压缩失败会指数退避（60s / 120s / 240s），连续 3 次后暂停自动重试，直到下一轮对话或上限被修改。

### 环境要求

- OpenCode **V2**（服务端插件使用 `Plugin.define` API；V1 插件已不再加载）。
- OpenCode Desktop **2.6.6 或更高版本**（用于输入栏胶囊）。桌面端已改写为 Rune 插件（`gui/plugin.toml`，API 合约 `1.14`，不依赖 1.22 才有的接口）；旧的 `gui-experimental.cjs` Electron 包已被移除，因为新版 Desktop 不再加载它。
- 桌面端插件声明了 `server-write` 能力（读写会话 metadata 以及请求压缩）。Desktop 首次加载时会请你确认插件来源与能力；插件文件有任何改动后会再次询问。

### 安装

使用 OpenCode CLI 安装：

```bash
opencode plugin add github:BrzngZing/opencode-context-limit
```

如需跟随 `main` 分支自动更新：

```bash
opencode plugin add github:BrzngZing/opencode-context-limit#main
```

或手动克隆到 OpenCode 插件目录：

```bash
git clone https://github.com/BrzngZing/opencode-context-limit.git \
  ~/.config/opencode/plugins/opencode-context-limit
```

Windows 默认为 `%USERPROFILE%\.config\opencode\plugins\opencode-context-limit`。

OpenCode 会自动发现该目录下的插件。如果插件放在别处，请在 `opencode.json` 的 `plugins` 中加入路径：

```json
{
  "plugins": ["./plugins/opencode-context-limit"]
}
```

服务端逻辑和斜杠命令立即生效。桌面端部分是 `gui/` 下的 Rune 插件：安装或更新文件后，在 OpenCode Desktop 的 **设置 → 扩展 → 插件** 中确认并重载它。如果想在安装前试用，可运行 `opencode-desktop --plugin-dir <路径>/gui`；`opencode-desktop --plugin-index` 会列出所有已加载插件、状态及其贡献项。

### 使用

| 操作 | 命令 |
| --- | --- |
| 设置固定上限 | `/context-limit 200k`、`/context-limit 64000` |
| 恢复模型默认 | `/context-limit auto` |
| 查看当前值 | `/context-limit` |
| 诊断信息 | `/context-limit debug` |

数值支持 `64000`、`64k`、`0.5m`、`6.4万`。下限为 16k（小窗口模型取窗口一半），超过模型 `limit.context` 的值会被截断。

### 工作方式

- 上限保存在 `session.metadata["context-limit"] = { tokens }`，GUI 与服务端读写同一字段，因此所有客户端保持一致。
- 桌面端直接使用 Desktop 会话状态里的用量（`Sessions.Get`，与上下文环一致），并通过缓存的服务器资源 `GET /api/session/{id}` 读取已保存的上限（Desktop 的 GUI `Session` 对象没有 `metadata` 字段）。其他已连接服务器上的会话通过 `Sessions.List({ server: "*" })` 解析。写入通过 `PATCH /api/session/{id}`，压缩通过 `POST /api/session/{id}/compact`；压缩请求带 `delivery: "queue"`，按队列顺序在下一个步骤边界执行。
- 首次读取 metadata 尚未返回或失败时，胶囊显示 `…` 而不是误导性的 `/自动`；之后会回退到最近一次确认的值，并在 `Models.Changed` 或服务端事件到达时刷新。“立即压缩”在请求返回前不会重复触发。
- 插件监听 `session.step.ended` / `session.step.failed`，比较该步骤的用量与上限；事件并发分发（同一会话内部仍串行评估），慢读取不会阻塞 `session.compaction.ended`。达到上限后调用 `session.compact({ sessionID, delivery: "queue" })`。
- 修改上限会立即重新评估：若当前上下文已超过新值，会马上请求压缩。
- 轮询每分钟运行一次作为兜底：仅当事件流失效且会话的 `updated` / `busy` / `idle` 指纹变化时才读取消息记录，否则只评估缓存状态；已不在会话列表中的会话缓存会被清理。
- 调色板命令发布为 `opencode-context-limit.set-limit`；斜杠命令 `/context-limit` 由服务端部分注册。服务端插件无法读取桌面端的语言设置，因此命令回复与描述使用中英双语。
- 压缩由 OpenCode 执行，默认保留约 15k（`compaction.keep.tokens`）的最近对话。
- 会话 metadata 采用「读取—修改—整体 PATCH」更新；若其他写入方恰好同时修改了**其他** metadata 字段，仍存在极小的竞态窗口。插件会在写入前立即重新读取，并在此说明该限制。

### 注意

- 当上限接近或超过模型窗口时，OpenCode 自带的自动压缩可能先触发，本插件不会阻止它。
- 压缩会重置上下文用量，因此设置很小的值（例如 32k）会按设计频繁压缩。

### 文件

```
opencode-context-limit/
├── .editorconfig           统一的格式规则
├── package.json            插件元数据与各部分导出
├── server.ts               服务端：事件监听、压缩触发、/context-limit 命令
├── gui/                    桌面端 Rune 插件（GUI 部分）
│   ├── plugin.toml         插件清单（contract 1.14，server-write 能力）
│   ├── init.js             输入栏胶囊 + 调色板命令
│   └── locales/            en.json、zh.json
├── test/plugin.test.js     服务端与 GUI 逻辑的 Bun 测试
├── CHANGELOG.md
├── LICENSE
└── README.md
```

使用 [Bun](https://bun.sh) 运行测试：`bun test`。

### 许可证

MIT © BrzngZing
