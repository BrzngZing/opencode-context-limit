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
- **Duplicate-safe** — at most one compaction request per assistant step and per execution; stale usage after a compaction cannot retrigger.

### Requirements

- OpenCode **V2** (server plugins use the `Plugin.define` API; V1 plugins no longer load).
- OpenCode Desktop **2.6.6 or newer** for the composer pill. The GUI part is a Rune plugin (`gui/plugin.toml`, API contract `1.22`); the legacy `gui-experimental.cjs` Electron bundle was removed because Desktop no longer loads it.
- The GUI part declares the `server-write` capability (read/write session metadata and request compaction). Desktop asks you to approve the plugin's provenance and capabilities the first time it loads, and again after any file in the plugin changes.

### Installation

Install as a package (requires access to the private repository):

```bash
opencode plugin add git+ssh://git@github.com/BrzngZing/opencode-context-limit.git
```

Or clone it manually into the OpenCode plugins directory:

```bash
git clone git@github.com:BrzngZing/opencode-context-limit.git \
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
- The GUI shows usage from the desktop session state (`Sessions.Get`, the same numbers as the context ring) and reads the stored limit through the cached server resource `GET /api/session/{id}` (Desktop's GUI `Session` object has no `metadata` field). Writes go through `PATCH /api/session/{id}`, compaction through `POST /api/session/{id}/compact`.
- The plugin listens for `session.step.ended` / `session.step.failed` and compares the step's reported usage with the limit. Once usage reaches the limit, it calls `session.compact` at the next safe boundary.
- Changing the limit re-evaluates immediately: if the current context already exceeds the new value, a compaction is requested right away.
- The palette command is published as `opencode-context-limit.set-limit`; the slash command `/context-limit` is registered by the server part.
- Compaction itself is performed by OpenCode; `compaction.keep.tokens` (about 15k by default) is preserved as recent context.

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
│   ├── plugin.toml         plugin manifest (contract 1.22, server-write capability)
│   ├── init.js             composer pill + palette command
│   └── locales/            en.json, zh.json
├── CHANGELOG.md
├── LICENSE
└── README.md
```

### License

MIT © BrzngZing

---

## 中文说明

### 功能

- **按会话生效** — 上限保存在 `session.metadata["context-limit"]`，只影响当前会话，服务端、桌面 UI 和斜杠命令共享同一份状态。
- **输入栏胶囊** — 会话栏显示 `上下文 42k/64k`；未设置时显示 `上下文 42k/自动`。点击可选择预设值、输入自定义值或立即压缩。
- **斜杠命令** — `/context-limit 64k` 设置、`/context-limit auto` 恢复自动、`/context-limit` 查看、`/context-limit debug` 诊断。
- **与桌面端上下文环一致** — 使用最新一步 provider 上报的 `input + output + reasoning + cache.read + cache.write` 计算用量。
- **不会重复压缩** — 每个 assistant 步骤、每次执行最多请求一次压缩；压缩后的旧用量不会再次触发。

### 环境要求

- OpenCode **V2**（服务端插件使用 `Plugin.define` API；V1 插件已不再加载）。
- OpenCode Desktop **2.6.6 或更高版本**（用于输入栏胶囊）。桌面端已改写为 Rune 插件（`gui/plugin.toml`，API 合约 `1.22`）；旧的 `gui-experimental.cjs` Electron 包已被移除，因为新版 Desktop 不再加载它。
- 桌面端插件声明了 `server-write` 能力（读写会话 metadata 以及请求压缩）。Desktop 首次加载时会请你确认插件来源与能力；插件文件有任何改动后会再次询问。

### 安装

以插件包方式安装（需要私有仓库的访问权限）：

```bash
opencode plugin add git+ssh://git@github.com/BrzngZing/opencode-context-limit.git
```

或手动克隆到 OpenCode 插件目录：

```bash
git clone git@github.com:BrzngZing/opencode-context-limit.git \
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
- 桌面端直接使用 Desktop 会话状态里的用量（`Sessions.Get`，与上下文环一致），并通过缓存的服务器资源 `GET /api/session/{id}` 读取已保存的上限（Desktop 的 GUI `Session` 对象没有 `metadata` 字段）。写入通过 `PATCH /api/session/{id}`，压缩通过 `POST /api/session/{id}/compact`。
- 插件监听 `session.step.ended` / `session.step.failed`，比较该步骤的用量与上限；达到上限后会在下一个安全点调用 `session.compact`。
- 修改上限会立即重新评估：若当前上下文已超过新值，会马上请求压缩。
- 调色板命令发布为 `opencode-context-limit.set-limit`；斜杠命令 `/context-limit` 由服务端部分注册。
- 压缩由 OpenCode 执行，默认保留约 15k（`compaction.keep.tokens`）的最近对话。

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
│   ├── plugin.toml         插件清单（contract 1.22，server-write 能力）
│   ├── init.js             输入栏胶囊 + 调色板命令
│   └── locales/            en.json、zh.json
├── CHANGELOG.md
├── LICENSE
└── README.md
```

### 许可证

MIT © BrzngZing
