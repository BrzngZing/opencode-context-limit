// OpenCode Desktop GUI part for the OpenCode Context Limit plugin.
//
// This file is intentionally plain CommonJS: the desktop app evaluates the
// `./gui-experimental` bundle with `Function("require", "module", "exports", code)`,
// so a JSX-free pill does not need a bundler.
const { Plugin, ComposerPill, Command } = require("@opencode/plugin/gui")

/** Kept in sync with the server part. */
const META_KEY = "context-limit"
const MIN_TOKENS = 16_000
const PRESETS = [32_000, 64_000, 128_000, 200_000]

function formatTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return "?"
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number % 1_000_000 === 0 ? 0 : 1)}M`
  if (number >= 1_000) return `${(number / 1_000).toFixed(number % 1_000 === 0 ? 0 : 1)}k`
  return String(Math.round(number))
}

function readLimit(info) {
  const raw = info && info.metadata ? info.metadata[META_KEY] : undefined
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (raw && typeof raw === "object" && typeof raw.tokens === "number" && Number.isFinite(raw.tokens)) {
    return raw.tokens
  }
  return undefined
}

/** Returns `null` for auto, `undefined` when the text is not a number. */
function parseLimit(text) {
  const raw = String(text == null ? "" : text)
    .trim()
    .toLowerCase()
    .replace(/[_,\s]/g, "")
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

/** Mirrors the server clamp so the stored value is always the enforced value. */
function clampLimit(value, window) {
  const size = typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined
  const floor = size && size < MIN_TOKENS ? Math.max(1_000, Math.floor(size / 2)) : MIN_TOKENS
  let next = Math.max(floor, value)
  if (size) next = Math.min(next, size)
  return Math.round(next)
}

function modelWindow(data, session, ref) {
  try {
    if (!session.location || !ref) return undefined
    const models = data.location.model.list(session.location) || []
    const model = models.find(
      (item) => item.providerID === ref.providerID && (item.id === ref.id || item.modelID === ref.id),
    )
    const window = model && model.limit ? model.limit.context : undefined
    return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined
  } catch {
    return undefined
  }
}

function usedTokens(tokens) {
  if (!tokens) return 0
  const cache = tokens.cache || {}
  return (
    (tokens.input || 0) +
    (tokens.output || 0) +
    (tokens.reasoning || 0) +
    (cache.read || 0) +
    (cache.write || 0)
  )
}

function currentUsed(data, session, info) {
  try {
    const messages = data.session.message.list(session.id) || []
    const boundary = info && info.revert ? info.revert.messageID : undefined
    const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
    if (boundary && boundaryIndex === -1) return 0
    const end = boundaryIndex === -1 ? messages.length : boundaryIndex

    let compactionIndex = -1
    for (let index = end - 1; index >= 0; index--) {
      const message = messages[index]
      if (message && message.type === "compaction" && message.status === "completed") {
        compactionIndex = index
        break
      }
    }

    for (let index = end - 1; index > compactionIndex; index--) {
      const message = messages[index]
      if (message && message.type === "assistant" && message.tokens) {
        return usedTokens(message.tokens)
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
  group: "上下文",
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
      "prompt.desc":
        "Compaction is requested after a step when the context reaches this many tokens. Use 64000, 64k, or auto.",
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
        const data = session.server && session.server.data
        const info = data && data.session.get(session.id)
        const window = modelWindow(data, session, info && info.model)
        const effective = tokens == null ? null : clampLimit(tokens, window)

        await writeLimit(session.server.client, session, effective)
        if (effective == null) {
          ctx.toast.show({ variant: "success", title: ctx.t("toast.cleared") })
        } else {
          ctx.toast.show({ variant: "success", title: ctx.t("toast.setPrefix") + formatTokens(effective) })
        }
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
        const window = modelWindow(data, session, info.model)
        const effective = limit == null ? undefined : clampLimit(limit, window)
        const used = currentUsed(data, session, info)
        const usedLabel = formatTokens(used)
        const prefix = ctx.t("pill.prefix")

        const label =
          effective == null
            ? `${prefix} ${usedLabel}/${ctx.t("pill.autoWord")}`
            : `${prefix} ${usedLabel}/${formatTokens(effective)}`
        const tone =
          effective == null
            ? undefined
            : used >= effective
              ? "danger"
              : used >= effective * 0.9
                ? "warning"
                : undefined

        const candidates = PRESETS.slice()
        if (window) candidates.push(Math.round(window * 0.5), Math.round(window * 0.75))

        const seen = new Set()
        const rows = []
        for (const candidate of candidates) {
          if (!candidate) continue
          if (window && candidate > window) continue
          const value = clampLimit(candidate, window)
          if (seen.has(value)) continue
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
          detail: effective == null ? "auto" : `${effective.toLocaleString("en-US")} tokens`,
          run: () => void ask(session, effective),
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
        const window = modelWindow(data, session, info && info.model)
        const current = readLimit(info)
        void ask(session, current == null ? undefined : clampLimit(current, window))
      },
    }))
  },
})
