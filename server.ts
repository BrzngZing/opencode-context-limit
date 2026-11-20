import { Plugin } from "@opencode/plugin"

/**
 * Per-session context limit.
 *
 * The limit is stored in `session.metadata["context-limit"] = { tokens }`, so it is
 * shared by the server, the desktop GUI and the slash command. When the provider
 * reports that a step used at least this many tokens, the plugin requests a
 * compaction at the next safe boundary.
 *
 * Tokens are read from the provider-reported usage of the latest assistant step:
 * `input + output + reasoning + cache.read + cache.write`. This matches the desktop
 * context ring, so the trigger and the UI agree.
 */

const META_KEY = "context-limit"
const CACHE_MS = 60_000
const MODEL_CACHE_MS = 5 * 60_000
const MIN_TOKENS = 16_000
const RETRIGGER_MS = 60_000

function readLimit(info) {
  const raw = info?.metadata?.[META_KEY]
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (raw && typeof raw === "object" && typeof raw.tokens === "number" && Number.isFinite(raw.tokens)) {
    return raw.tokens
  }
  return undefined
}

function asArray(value, keys) {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object") {
    for (const key of keys) {
      if (Array.isArray(value[key])) return value[key]
    }
  }
  return []
}

function usedTokens(tokens) {
  if (!tokens) return 0
  // Same formula as the desktop context ring: cache reads are most of the prompt
  // for providers with prompt caching, so they must be included.
  return (
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  )
}

function usageFromMessages(messages, boundary) {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
  if (boundary && boundaryIndex === -1) return undefined
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex

  let compactionIndex = -1
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type === "compaction" && message.status === "completed") {
      compactionIndex = index
      break
    }
  }

  for (let index = end - 1; index > compactionIndex; index--) {
    const message = messages[index]
    if (message.type === "assistant" && message.tokens) {
      return { messageID: message.id, tokens: message.tokens }
    }
  }
  return undefined
}

function clampLimit(value, window) {
  const floor = window && window < MIN_TOKENS ? Math.max(1_000, Math.floor(window / 2)) : MIN_TOKENS
  let next = Math.max(floor, value)
  if (window && Number.isFinite(window)) next = Math.min(next, window)
  return Math.round(next)
}

function parseLimit(text) {
  const raw = String(text ?? "").trim().toLowerCase().replace(/[_,\s]/g, "")
  if (!raw) return undefined
  if (raw === "auto" || raw === "default" || raw === "off" || raw === "reset") return null
  const match = /^([0-9]*\.?[0-9]+)(k|m|万)?$/.exec(raw)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = match[2]
  if (unit === "k") return Math.round(value * 1_000)
  if (unit === "m") return Math.round(value * 1_000_000)
  if (unit === "万") return Math.round(value * 10_000)
  return Math.round(value)
}

function formatTokens(value) {
  return Number(value).toLocaleString("en-US")
}

// The plugin context mirrors the server client: reads return `{ data: ... }`.
// Unwrap so the same code works whether or not a method already returns the value.
function unwrap(value) {
  if (value && typeof value === "object" && !Array.isArray(value) && "data" in value) return value.data
  return value
}

export default Plugin.define({
  id: "opencode-context-limit",
  async setup(ctx) {
    /** sessionID -> { tokens, window, at } */
    const limits = new Map()
    /** sessionID -> { messageID, tokens } */
    const lastStep = new Map()
    /** sessionIDs with a compaction request in flight */
    const pending = new Set()
    /** sessionIDs already compacted during the current execution */
    const compacted = new Set()
    /** sessionID -> assistant messageID that already requested a compaction */
    const compactedStep = new Map()
    /** sessionID -> timestamp of the last request */
    const lastCompactAt = new Map()
    /** sessionID -> timestamp of the in-flight request */
    const pendingAt = new Map()

    let models = []
    let modelsAt = 0

    async function loadModels() {
      if (models.length > 0 && Date.now() - modelsAt < MODEL_CACHE_MS) return models
      models = asArray(unwrap(await ctx.model.list()), ["data", "models", "items"])
      modelsAt = Date.now()
      return models
    }

    async function loadLimit(sessionID, force = false) {
      const cached = limits.get(sessionID)
      if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached

      const info = unwrap(await ctx.session.get({ sessionID }))
      const ref = info?.model
      let window
      if (ref) {
        const list = await loadModels()
        const model = list.find(
          (item) => item.providerID === ref.providerID && (item.id === ref.id || item.modelID === ref.id),
        )
        window = model?.limit?.context
      }

      const entry = { tokens: readLimit(info), window, at: Date.now() }
      limits.set(sessionID, entry)
      return entry
    }

    async function writeLimit(sessionID, tokens) {
      const info = unwrap(await ctx.session.get({ sessionID }))
      const metadata = { ...(info?.metadata ?? {}) }
      if (tokens == null) delete metadata[META_KEY]
      else metadata[META_KEY] = { tokens }
      await ctx.session.update({ sessionID, metadata })
      limits.delete(sessionID)
    }

    async function maybeCompact(sessionID, fallback = false) {
      if (pending.has(sessionID) || compacted.has(sessionID)) return

      const entry = await loadLimit(sessionID)
      if (entry.tokens == null) return

      let step = lastStep.get(sessionID)
      if (!step && fallback) {
        try {
          const info = unwrap(await ctx.session.get({ sessionID }))
          const messages = unwrap(await ctx.session.context({ sessionID }))
          step = usageFromMessages(messages, info?.revert?.messageID)
          if (step) lastStep.set(sessionID, step)
        } catch (error) {
          console.error("[context-limit] could not read the current context", error)
          return
        }
      }
      if (!step) return
      // The same assistant step must never request a second compaction: normally a
      // compaction ended event clears the cached step, but be defensive so a racing
      // step/execution event cannot stack a duplicate request.
      if (step.messageID && compactedStep.get(sessionID) === step.messageID) return

      const limit = clampLimit(entry.tokens, entry.window)
      const used = usedTokens(step.tokens)
      if (used < limit) return

      const previous = lastCompactAt.get(sessionID) ?? 0
      if (Date.now() - previous < RETRIGGER_MS && used < limit * 1.2) return

      pending.add(sessionID)
      pendingAt.set(sessionID, Date.now())
      compacted.add(sessionID)
      if (step.messageID) compactedStep.set(sessionID, step.messageID)
      lastCompactAt.set(sessionID, Date.now())
      try {
        await ctx.session.compact({ sessionID })
      } catch (error) {
        pending.delete(sessionID)
        pendingAt.delete(sessionID)
        console.error("[context-limit] compaction request failed", error)
      }
    }

    async function pollSessions() {
      const directory = ctx.location?.directory
      if (!directory) return
      const page = unwrap(await ctx.session.list({ directory, limit: 50 }))
      const sessions = Array.isArray(page) ? page : (page?.sessions ?? [])
      for (const info of sessions) {
        if (!info?.id || !info.metadata || info.metadata[META_KEY] == null) continue
        if (pending.has(info.id)) {
          const at = pendingAt.get(info.id) ?? 0
          if (Date.now() - at > 120_000) {
            pending.delete(info.id)
            pendingAt.delete(info.id)
            compacted.delete(info.id)
          } else {
            continue
          }
        }
        if (compacted.has(info.id)) continue
        try {
          const messages = unwrap(await ctx.session.context({ sessionID: info.id }))
          const step = usageFromMessages(messages, info.revert?.messageID)
          if (!step) continue
          lastStep.set(info.id, step)
          await maybeCompact(info.id)
        } catch (error) {
          console.error("[context-limit] poll check failed", info.id, error)
        }
      }
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "context-limit",
        description:
          "设置当前会话的上下文上限（触发压缩的大小），例如 /context-limit 64k 或 /context-limit auto",
        execute: async ({ sessionID, prompt }) => {
          const text = String(prompt?.text ?? "").trim()
          if (text === "debug") {
            const info = unwrap(await ctx.session.get({ sessionID }))
            const messages = unwrap(await ctx.session.context({ sessionID }))
            const usage = usageFromMessages(messages, info?.revert?.messageID)
            const entry = await loadLimit(sessionID, true)
            const step = usage ?? lastStep.get(sessionID)
            let listInfo
            try {
              const page = unwrap(await ctx.session.list({ directory: ctx.location?.directory, limit: 50 }))
              const sessions = Array.isArray(page) ? page : (page?.sessions ?? [])
              listInfo = {
                count: sessions.length,
                ids: sessions.slice(0, 8).map((item) => item.id),
                found: sessions.some((item) => item.id === sessionID),
                meta: sessions
                  .filter((item) => item.metadata?.[META_KEY] != null)
                  .map((item) => ({ id: item.id, tokens: item.metadata[META_KEY]?.tokens })),
              }
            } catch (error) {
              listInfo = { error: String(error?.message ?? error) }
            }
            await ctx.session.synthetic({
              sessionID,
              text:
                "context-limit debug " +
                JSON.stringify({
                  location: ctx.location?.directory,
                  limit: entry.tokens,
                  window: entry.window,
                  used: usedTokens(step?.tokens),
                  fromEvent: lastStep.has(sessionID),
                  pending: pending.has(sessionID),
                  compacted: compacted.has(sessionID),
                  lastCompactAt: lastCompactAt.get(sessionID) ?? null,
                  list: listInfo,
                }),
            })
            return
          }
          if (!text) {
            const entry = await loadLimit(sessionID, true)
            const current = entry.tokens == null ? "auto（模型默认）" : formatTokens(entry.tokens)
            const window = entry.window ? ` 模型窗口：${formatTokens(entry.window)}。` : ""
            await ctx.session.synthetic({
              sessionID,
              text: `当前上下文上限：${current}。${window}\n用法：/context-limit <tokens|auto>（例如 64000、64k、128k）。`,
            })
            return
          }

          const value = parseLimit(text)
          if (value === undefined) {
            await ctx.session.synthetic({
              sessionID,
              text: `无法解析 “${text}”。请使用 token 数（如 64000、64k、0.5m、6.4万）或 auto。`,
            })
            return
          }

          if (value === null) {
            await writeLimit(sessionID, undefined)
            await ctx.session.synthetic({
              sessionID,
              text: "已清除上下文上限，恢复使用模型自带的压缩阈值。",
            })
            return
          }

          const entry = await loadLimit(sessionID, true)
          const effective = clampLimit(value, entry.window)
          await writeLimit(sessionID, effective)
          const clamped = effective !== value ? `（已从 ${formatTokens(value)} 截断）` : ""
          await ctx.session.synthetic({
            sessionID,
            text: `上下文上限已设为 ${formatTokens(effective)} tokens${clamped}。之后每个步骤结束时，若上下文达到该大小就会请求压缩。`,
          })
        },
      })
    })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.step.ended",
            "session.step.failed",
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.interrupted",
            "session.execution.failed",
            "session.compaction.ended",
            "session.compaction.failed",
            "session.metadata.updated",
          ],
          signal: controller.signal,
        })) {
          const type = event.type

          if (type === "session.step.ended" || type === "session.step.failed") {
            const sessionID = event.data.sessionID
            if (event.data.tokens) {
              lastStep.set(sessionID, {
                messageID: event.data.assistantMessageID,
                tokens: event.data.tokens,
              })
            }
            await maybeCompact(sessionID).catch((error) => console.error("[context-limit] step check failed", error))
            continue
          }

          if (type === "session.execution.started") {
            compacted.delete(event.data.sessionID)
            continue
          }

          if (
            type === "session.execution.succeeded" ||
            type === "session.execution.interrupted" ||
            type === "session.execution.failed"
          ) {
            await maybeCompact(event.data.sessionID).catch((error) =>
              console.error("[context-limit] execution check failed", error),
            )
            continue
          }

          if (type === "session.compaction.ended" || type === "session.compaction.failed") {
            const sessionID = event.data.sessionID
            pending.delete(sessionID)
            pendingAt.delete(sessionID)
            lastCompactAt.set(sessionID, Date.now())
            // Usage recorded before the compaction no longer describes the context.
            // Drop it so polling cannot retrigger with stale token counts.
            lastStep.delete(sessionID)
            continue
          }

          if (type === "session.metadata.updated") {
            const sessionID = event.data.sessionID
            limits.delete(sessionID)
            // The user may have just lowered the limit below the current usage.
            compacted.delete(sessionID)
            await maybeCompact(sessionID, true).catch((error) =>
              console.error("[context-limit] metadata check failed", error),
            )
            continue
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[context-limit] event loop failed", error)
      }
    })()

    const poll = setInterval(() => {
      void pollSessions().catch((error) => console.error("[context-limit] poll failed", error))
    }, 15_000)

    return () => {
      controller.abort()
      clearInterval(poll)
    }
  },
})
