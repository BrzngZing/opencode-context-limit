// OpenCode Desktop GUI part for the context-limit plugin.
// This is intentionally plain CommonJS: the desktop app evaluates the
// `./gui-experimental` bundle with `Function("require", "module", "exports", code)`,
// so no bundler is required for a JSX-free composer pill.
const { Plugin, ComposerPill, Command } = require("@opencode/plugin/gui")

const META_KEY = "context-limit"

function formatTokens(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return "?"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`
  return String(Math.round(n))
}

function readLimit(info) {
  const raw = info && info.metadata ? info.metadata[META_KEY] : undefined
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (raw && typeof raw === "object" && typeof raw.tokens === "number" && Number.isFinite(raw.tokens)) return raw.tokens
  return undefined
}

function parseLimit(text) {
  const raw = String(text == null ? "" : text).trim().toLowerCase().replace(/[_,\s]/g, "")
  if (!raw) return undefined
  if (raw === "auto" || raw === "default" || raw === "off" || raw === "reset") return null
  const match = /^([0-9]*\.?[0-9]+)(k|m|万)?$/.exec(raw)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  if (match[2] === "k") return Math.round(value * 1_000)
  if (match[2] === "m") return Math.round(value * 1_000_000)
  if (match[2] === "万") return Math.round(value * 10_000)
  return Math.round(value)
}

function modelWindow(data, session, ref) {
  try {
    if (!session.location || !ref) return undefined
    const models = data.location.model.list(session.location) || []
    const model = models.find(
      (item) => item.providerID === ref.providerID && (item.id === ref.id || item.modelID === ref.id),
    )
    return model && model.limit ? model.limit.context : undefined
  } catch {
    return undefined
  }
}

function currentUsed(data, session, info) {
  try {
    const messages = data.session.message.list(session.id) || []
    const boundary = info && info.revert ? info.revert.messageID : undefined
    const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
    if (boundary && boundaryIndex === -1) return 0
    const end = boundaryIndex === -1 ? messages.length : boundaryIndex

    let compactionIndex = -1
    for (let i = end - 1; i >= 0; i--) {
      const message = messages[i]
      if (message && message.type === "compaction" && message.status === "completed") {
        compactionIndex = i
        break
      }
    }

    for (let i = end - 1; i > compactionIndex; i--) {
      const message = messages[i]
      if (message && message.type === "assistant" && message.tokens) {
        const tokens = message.tokens
        const cache = tokens.cache || {}
        return (
          (tokens.input || 0) +
          (tokens.output || 0) +
          (tokens.reasoning || 0) +
          (cache.read || 0) +
          (cache.write || 0)
        )
      }
    }
  } catch {
    // The message store may not be synced yet.
  }
  return 0
}

async function writeLimit(client, session, tokens) {
  const response = await client.session.get({ sessionID: session.id })
  const info = response && response.data ? response.data : response
  const metadata = Object.assign({}, (info && info.metadata) || {})
  if (tokens == null) delete metadata[META_KEY]
  else metadata[META_KEY] = { tokens }
  await client.session.update({ sessionID: session.id, metadata })
}

const zh = {
  "pill.prefix": "上下文",
  "pill.autoWord": "自动",
  "pill.label": "上下文上限（触发压缩的大小）",
  "pill.custom": "自定义…",
  "pill.default": "模型默认（自动）",
  "pill.compactNow": "立即压缩",
  "group": "上下文",
  "prompt.title": "上下文上限",
  "prompt.desc": "当上下文达到该 token 数后，会在步骤结束时触发会话压缩。可填 64000、64k 或 auto。",
  "prompt.placeholder": "64000",
  "toast.cleared": "已恢复模型默认",
  "toast.setPrefix": "上下文上限：",
  "toast.failed": "无法修改上下文上限",
  "toast.invalid": "无效的数值",
  "toast.compact": "已请求压缩",
  "toast.compactFailed": "压缩请求失败",
}

module.exports = Plugin.define({
  i18n: {
    en: {
      "pill.prefix": "Context",
      "pill.autoWord": "auto",
      "pill.label": "Context limit (compaction trigger)",
      "pill.custom": "Custom…",
      "pill.default": "Model default (auto)",
      "pill.compactNow": "Compact now",
      group: "Context",
      "prompt.title": "Context limit",
      "prompt.desc": "Compaction is requested after a step when the context reaches this many tokens. Use 64000, 64k, or auto.",
      "prompt.placeholder": "64000",
      "toast.cleared": "Context limit cleared",
      "toast.setPrefix": "Context limit: ",
      "toast.failed": "Could not update the context limit",
      "toast.invalid": "Invalid value",
      "toast.compact": "Compaction requested",
      "toast.compactFailed": "Compaction request failed",
    },
    zh,
    "zh-CN": zh,
  },
  setup(ctx) {
    async function apply(session, tokens) {
      try {
        await writeLimit(session.server.client, session, tokens)
        if (tokens == null) ctx.toast.show({ variant: "success", title: ctx.t("toast.cleared") })
        else ctx.toast.show({ variant: "success", title: ctx.t("toast.set", { value: formatTokens(tokens) }) })
      } catch (error) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("toast.failed"),
          description: String((error && error.message) || error),
        })
      }
    }

    async function ask(session, current) {
      const value = await ctx.dialogs.prompt({
        title: ctx.t("prompt.title"),
        description: ctx.t("prompt.desc"),
        placeholder: ctx.t("prompt.placeholder"),
        value: current == null ? "" : String(current),
      })
      if (value == null) return
      const parsed = parseLimit(value)
      if (parsed === undefined) {
        ctx.toast.show({ variant: "error", title: ctx.t("toast.invalid"), description: value })
        return
      }
      await apply(session, parsed)
    }

    async function compactNow(session) {
      try {
        await session.server.client.session.compact({ sessionID: session.id })
        ctx.toast.show({ title: ctx.t("toast.compact") })
      } catch (error) {
        ctx.toast.show({
          variant: "error",
          title: ctx.t("toast.compactFailed"),
          description: String((error && error.message) || error),
        })
      }
    }

    ctx.add(ComposerPill, {
      id: "limit",
      order: 20,
      show(input) {
        const session = input.session
        const data = session.server && session.server.data
        if (!data) return undefined
        const info = data.session.get(session.id)
        if (!info) return undefined

        const limit = readLimit(info)
        const used = currentUsed(data, session, info)
        const win = modelWindow(data, session, info.model)
        const effective = limit == null ? undefined : win ? Math.min(limit, win) : limit
        const usedLabel = formatTokens(used)
        const prefix = ctx.t("pill.prefix")
        const label =
          limit == null
            ? `${prefix} ${usedLabel}/${ctx.t("pill.autoWord")}`
            : `${prefix} ${usedLabel}/${formatTokens(effective)}`
        const tone = effective && used >= effective * 0.9 ? "warning" : undefined

        const candidates = [32_000, 64_000, 128_000, 200_000]
        if (win) candidates.push(Math.round(win * 0.5), Math.round(win * 0.75))
        const seen = new Set()
        const rows = []
        for (const value of candidates) {
          if (!value || seen.has(value)) continue
          if (win && value >= win) continue
          seen.add(value)
          rows.push({
            id: `set-${value}`,
            label: formatTokens(value),
            detail: `${value.toLocaleString("en-US")} tokens`,
            run: () => void apply(session, value),
          })
        }

        rows.push({
          id: "custom",
          label: ctx.t("pill.custom"),
          detail: limit == null ? "auto" : String(limit),
          run: () => void ask(session, limit),
        })
        rows.push({
          id: "default",
          label: ctx.t("pill.default"),
          run: () => void apply(session, null),
        })
        rows.push({
          id: "compact",
          label: ctx.t("pill.compactNow"),
          run: () => void compactNow(session),
        })

        return {
          label,
          tone,
          title: ctx.t("pill.label"),
          rows,
        }
      },
    })

    ctx.add(Command, () => ({
      id: "set-limit",
      title: ctx.t("pill.label"),
      group: ctx.t("group"),
      section: "session",
      run: (input) => {
        const session = ctx.sessions.current()
        if (!session) return
        const argument = input == null ? "" : String(input).trim()
        if (argument) {
          const parsed = parseLimit(argument)
          if (parsed === undefined) {
            ctx.toast.show({ variant: "error", title: ctx.t("toast.invalid"), description: argument })
            return
          }
          void apply(session, parsed)
          return
        }
        const data = session.server && session.server.data
        const info = data && data.session.get(session.id)
        void ask(session, readLimit(info))
      },
    }))
  },
})
