import { Plugin } from "@opencode/plugin"

/**
 * OpenCode Context Limit
 *
 * Per-session control of the context size that triggers a compaction.
 *
 * The value lives in `session.metadata["context-limit"] = { tokens }`, so the
 * server, the desktop GUI and the `/context-limit` command share one source of
 * truth. Usage is the provider-reported `input + output + reasoning +
 * cache.read + cache.write` of the latest assistant step, which matches the
 * desktop context ring.
 *
 * Compaction is requested at a step boundary once usage reaches the limit. A
 * step and an execution each request at most one compaction, and stale usage
 * recorded before a compaction is discarded so it cannot trigger a second one.
 */

const LOG_PREFIX = "[opencode-context-limit]"

/** Kept for compatibility with sessions created by earlier versions. */
const META_KEY = "context-limit"

const LIMIT_CACHE_MS = 60_000
const MODEL_CACHE_MS = 5 * 60_000
const MIN_TOKENS = 16_000
const RETRIGGER_MS = 60_000
const PENDING_TIMEOUT_MS = 120_000
const POLL_MS = 60_000
const EVENT_RETRY_MS = 5_000
/** Consecutive failed compactions after which automatic retries pause until the next turn or a limit change. */
const MAX_COMPACT_FAILURES = 3

type TokenUsage = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

type StepUsage = {
  messageID?: string
  tokens: TokenUsage
}

type LimitEntry = {
  tokens?: number
  window?: number
  at: number
}

type SessionModelRef = {
  providerID?: string
  id?: string
}

type SessionInfo = {
  id?: string
  metadata?: Record<string, unknown>
  model?: SessionModelRef
  revert?: { messageID?: string }
  time?: { busy?: number; idle?: number; updated?: number; created?: number }
}

type MessageInfo = {
  id: string
  type?: string
  status?: string
  reason?: string
  tokens?: TokenUsage
  time?: { created?: number }
}

type SessionSummary = SessionInfo

function logError(message: string, error: unknown) {
  console.error(`${LOG_PREFIX} ${message}`, error)
}

function unwrap<T = unknown>(value: T | { data: T }): T {
  if (value && typeof value === "object" && !Array.isArray(value) && "data" in value) {
    return (value as { data: T }).data
  }
  return value as T
}

function asArray<T>(value: unknown, keys: readonly string[]): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === "object") {
    for (const key of keys) {
      const candidate = (value as Record<string, unknown>)[key]
      if (Array.isArray(candidate)) return candidate as T[]
    }
  }
  return []
}

function readLimit(info: SessionInfo | undefined): number | undefined {
  const raw = info?.metadata?.[META_KEY]
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (raw && typeof raw === "object") {
    const tokens = (raw as { tokens?: unknown }).tokens
    if (typeof tokens === "number" && Number.isFinite(tokens)) return tokens
  }
  return undefined
}

function toNumber(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function usedTokens(tokens: TokenUsage | undefined): number {
  if (!tokens) return 0
  return (
    toNumber(tokens.input) +
    toNumber(tokens.output) +
    toNumber(tokens.reasoning) +
    toNumber(tokens.cache?.read) +
    toNumber(tokens.cache?.write)
  )
}

function usageFromMessages(messages: MessageInfo[] | undefined, boundary?: string): StepUsage | undefined {
  if (!Array.isArray(messages)) return undefined

  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
  if (boundary && boundaryIndex === -1) return undefined
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex

  let compactionIndex = -1
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type === "compaction" && message.status === "completed") {
      compactionIndex = index
      break
    }
  }

  for (let index = end - 1; index > compactionIndex; index--) {
    const message = messages[index]
    if (message?.type === "assistant" && message.tokens) {
      return { messageID: message.id, tokens: message.tokens }
    }
  }
  return undefined
}

function clampLimit(value: number, window?: number): number {
  const size = typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined
  const floor = size && size < MIN_TOKENS ? Math.max(1_000, Math.floor(size / 2)) : MIN_TOKENS
  let next = Math.max(floor, value)
  if (size) next = Math.min(next, size)
  return Math.round(next)
}

/** Returns `null` for auto, `undefined` when the text is not a number. */
function parseLimit(text: string): number | null | undefined {
  const raw = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_,\s]/g, "")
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

function formatTokens(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "auto"
}

export default Plugin.define({
  id: "opencode-context-limit",
  async setup(ctx) {
    /** sessionID -> resolved limit and model window */
    const limits = new Map<string, LimitEntry>()
    /** sessionID -> latest reported assistant usage */
    const lastStep = new Map<string, StepUsage>()
    /** sessionIDs with a compaction request in flight */
    const pending = new Set<string>()
    /** sessionID -> when the in-flight request started */
    const pendingAt = new Map<string, number>()
    /** sessionIDs that already requested a compaction in the current execution */
    const compacted = new Set<string>()
    /** sessionID -> assistant messageID that already requested a compaction */
    const compactedStep = new Map<string, string>()
    /** sessionID -> when the last compaction was requested */
    const lastCompactAt = new Map<string, number>()
    /** sessionIDs currently being evaluated, so poll and events cannot race */
    const checking = new Set<string>()
    /** sessionIDs that asked for another check while one was running */
    const requeue = new Set<string>()
    /** sessionID -> consecutive failed compaction attempts */
    const failures = new Map<string, number>()
    /** sessionID -> fingerprint of the last polled session state (poll fallback only) */
    const scanned = new Map<string, string>()

    let models: unknown[] = []
    let modelsAt = 0
    let polling = false
    /** True once the event stream delivered something since it was (re)opened. */
    let eventsHealthy = false

    function clearPending(sessionID: string) {
      pending.delete(sessionID)
      pendingAt.delete(sessionID)
    }

    function resetExecution(sessionID: string) {
      compacted.delete(sessionID)
      compactedStep.delete(sessionID)
    }

    function recordFailure(sessionID: string, at = Date.now()) {
      failures.set(sessionID, (failures.get(sessionID) ?? 0) + 1)
      lastCompactAt.set(sessionID, at)
      resetExecution(sessionID)
    }

    function pruneSession(sessionID: string) {
      limits.delete(sessionID)
      lastStep.delete(sessionID)
      clearPending(sessionID)
      resetExecution(sessionID)
      lastCompactAt.delete(sessionID)
      failures.delete(sessionID)
      scanned.delete(sessionID)
      requeue.delete(sessionID)
    }

    /**
     * Called when a compaction request has been pending longer than
     * PENDING_TIMEOUT_MS. `ctx.session.compact()` only queues the request; it
     * runs at the next step boundary. Long tool calls and slow models can
     * legitimately take far longer than the timeout, so check the server state
     * before deciding the completion event was lost. Returns true while the
     * request should still be considered in flight.
     */
    async function pendingExpired(sessionID: string): Promise<boolean> {
      const startedAt = pendingAt.get(sessionID) ?? 0
      if (Date.now() - startedAt < PENDING_TIMEOUT_MS) return false

      try {
        const info = unwrap<SessionInfo>(await ctx.session.get({ sessionID }))
        const time = info?.time
        const busy =
          time && typeof time.busy === "number" && (typeof time.idle !== "number" || time.busy > time.idle)
        if (busy) {
          // The step is still running; the queued compaction runs at its boundary.
          pendingAt.set(sessionID, Date.now())
          return true
        }

        const messages = unwrap<MessageInfo[]>(await ctx.session.context({ sessionID }))
        if (Array.isArray(messages)) {
          for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index]
            if (message?.type !== "compaction") continue
            const created = message.time?.created ?? 0
            if (message.status === "running") {
              pendingAt.set(sessionID, Date.now())
              return true
            }
            if (created >= startedAt) {
              // A compaction admitted by this request has already finished.
              clearPending(sessionID)
              lastStep.delete(sessionID)
              scanned.delete(sessionID)
              if (message.status === "failed") recordFailure(sessionID)
              else failures.delete(sessionID)
              return false
            }
          }
        }
      } catch (error) {
        logError(`could not verify pending compaction for ${sessionID}`, error)
        // Do not risk queueing a duplicate: check again after half a timeout.
        pendingAt.set(sessionID, Date.now() - Math.floor(PENDING_TIMEOUT_MS / 2))
        return true
      }

      // The session is idle, no compaction ran and none is running: the event
      // was lost or the request was dropped. Allow a fresh evaluation.
      clearPending(sessionID)
      resetExecution(sessionID)
      lastStep.delete(sessionID)
      scanned.delete(sessionID)
      return false
    }

    async function loadModels() {
      if (models.length > 0 && Date.now() - modelsAt < MODEL_CACHE_MS) return models
      models = asArray(unwrap(await ctx.model.list()), ["data", "models", "items"])
      modelsAt = Date.now()
      return models
    }

    async function modelWindow(ref: SessionModelRef | undefined): Promise<number | undefined> {
      if (!ref?.providerID || !ref?.id) return undefined
      try {
        const list = await loadModels()
        const model = list.find(
          (item: any) => item.providerID === ref.providerID && (item.id === ref.id || item.modelID === ref.id),
        ) as any
        const window = model?.limit?.context
        return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined
      } catch (error) {
        logError("could not read the model list", error)
        return undefined
      }
    }

    async function loadLimit(sessionID: string, force = false): Promise<LimitEntry> {
      const cached = limits.get(sessionID)
      if (!force && cached && Date.now() - cached.at < LIMIT_CACHE_MS) return cached

      const info = unwrap<SessionInfo>(await ctx.session.get({ sessionID }))
      const entry: LimitEntry = {
        tokens: readLimit(info),
        window: await modelWindow(info?.model),
        at: Date.now(),
      }
      limits.set(sessionID, entry)
      return entry
    }

    async function writeLimit(sessionID: string, tokens: number | undefined) {
      const info = unwrap<SessionInfo>(await ctx.session.get({ sessionID }))
      const metadata = { ...(info?.metadata ?? {}) }
      if (tokens == null) delete metadata[META_KEY]
      else metadata[META_KEY] = { tokens }
      await ctx.session.update({ sessionID, metadata })
      limits.delete(sessionID)
    }

    async function resolveStep(sessionID: string, fallback: boolean): Promise<StepUsage | undefined> {
      const cached = lastStep.get(sessionID)
      if (cached || !fallback) return cached

      const info = unwrap<SessionInfo>(await ctx.session.get({ sessionID }))
      const messages = unwrap<MessageInfo[]>(await ctx.session.context({ sessionID }))
      const step = usageFromMessages(messages, info?.revert?.messageID)
      if (step) lastStep.set(sessionID, step)
      return step
    }

    async function maybeCompact(sessionID: string, options: { fallback?: boolean } = {}) {
      if (checking.has(sessionID)) {
        // Re-evaluate after the running check so a limit changed mid-check is
        // applied immediately instead of waiting for the next poll.
        requeue.add(sessionID)
        return
      }
      checking.add(sessionID)

      try {
        if (pending.has(sessionID)) {
          if (!(await pendingExpired(sessionID))) return
        }
        if (compacted.has(sessionID)) return
        if ((failures.get(sessionID) ?? 0) >= MAX_COMPACT_FAILURES) return

        const entry = await loadLimit(sessionID)
        if (entry.tokens == null) return

        const step = await resolveStep(sessionID, options.fallback === true)
        if (!step) return
        if (step.messageID && compactedStep.get(sessionID) === step.messageID) return

        const limit = clampLimit(entry.tokens, entry.window)
        const used = usedTokens(step.tokens)
        if (used < limit) return

        const previous = lastCompactAt.get(sessionID) ?? 0
        const failureCount = failures.get(sessionID) ?? 0
        // Back off after failures: 60s, 120s, 240s.
        const retryDelay = RETRIGGER_MS * 2 ** Math.min(Math.max(failureCount - 1, 0), 3)
        if (Date.now() - previous < retryDelay) return

        const requestedAt = Date.now()
        pending.add(sessionID)
        pendingAt.set(sessionID, requestedAt)
        compacted.add(sessionID)
        if (step.messageID) compactedStep.set(sessionID, step.messageID)
        lastCompactAt.set(sessionID, requestedAt)

        try {
          // Queue behind anything already waiting so the compaction runs at the
          // next step boundary in order.
          await ctx.session.compact({ sessionID, delivery: "queue" })
        } catch (error) {
          clearPending(sessionID)
          recordFailure(sessionID)
          logError(`compaction request failed for ${sessionID}`, error)
        }
      } finally {
        checking.delete(sessionID)
        if (requeue.delete(sessionID)) void maybeCompact(sessionID, { fallback: true })
      }
    }

    async function pollSessions() {
      if (polling) return
      polling = true

      try {
        const directory = ctx.location?.directory
        if (!directory) return

        const page = unwrap(await ctx.session.list({ directory, limit: 50 }))
        const sessions = asArray<SessionSummary>(page, ["sessions", "items"])
        const live = new Set<string>()

        for (const info of sessions) {
          if (!info?.id) continue
          live.add(info.id)
          if (info.metadata?.[META_KEY] == null) continue

          // A pending or already handled request only needs its light-weight
          // state check (timeout / retry backoff); no transcript reads.
          if (pending.has(info.id) || compacted.has(info.id)) {
            await maybeCompact(info.id)
            continue
          }

          // While the event stream is delivering events, step usage is kept up
          // to date by `session.step.*`; only cached state is evaluated here.
          if (eventsHealthy && lastStep.has(info.id)) {
            await maybeCompact(info.id)
            continue
          }

          const fingerprint = `${info.time?.updated ?? ""}:${info.time?.busy ?? ""}:${info.time?.idle ?? ""}:${info.revert?.messageID ?? ""}`
          if (scanned.get(info.id) === fingerprint && lastStep.has(info.id)) {
            await maybeCompact(info.id)
            continue
          }

          try {
            const messages = unwrap<MessageInfo[]>(await ctx.session.context({ sessionID: info.id }))
            const step = usageFromMessages(messages, info.revert?.messageID)
            scanned.set(info.id, fingerprint)
            if (!step) continue
            lastStep.set(info.id, step)
            await maybeCompact(info.id)
          } catch (error) {
            logError(`poll check failed for ${info.id}`, error)
          }
        }

        // Drop cached state for sessions that left this location's list.
        const tracked = new Set<string>([
          ...limits.keys(),
          ...lastStep.keys(),
          ...pending,
          ...compacted,
          ...failures.keys(),
          ...lastCompactAt.keys(),
          ...scanned.keys(),
        ])
        for (const sessionID of tracked) {
          if (!live.has(sessionID) && !checking.has(sessionID)) pruneSession(sessionID)
        }
      } finally {
        polling = false
      }
    }

    async function handleEvent(event: any) {
      switch (event.type) {
        case "session.step.ended":
        case "session.step.failed": {
          const sessionID: string = event.data.sessionID
          if (event.data.tokens != null) {
            lastStep.set(sessionID, {
              messageID: event.data.assistantMessageID,
              tokens: event.data.tokens,
            })
          }
          await maybeCompact(sessionID)
          return
        }
        case "session.execution.started": {
          const sessionID: string = event.data.sessionID
          resetExecution(sessionID)
          // A new turn gets a fresh set of automatic retries.
          failures.delete(sessionID)
          return
        }
        case "session.execution.succeeded":
        case "session.execution.interrupted":
        case "session.execution.failed": {
          await maybeCompact(event.data.sessionID)
          return
        }
        case "session.compaction.ended": {
          const sessionID: string = event.data.sessionID
          clearPending(sessionID)
          lastCompactAt.set(sessionID, Date.now())
          failures.delete(sessionID)
          // Usage recorded before the compaction no longer describes the context.
          lastStep.delete(sessionID)
          scanned.delete(sessionID)
          return
        }
        case "session.compaction.failed": {
          const sessionID: string = event.data.sessionID
          clearPending(sessionID)
          // Retries back off and stop after MAX_COMPACT_FAILURES until the next
          // turn starts or the limit changes.
          recordFailure(sessionID)
          scanned.delete(sessionID)
          return
        }
        case "session.metadata.updated": {
          const sessionID: string = event.data.sessionID
          limits.delete(sessionID)
          failures.delete(sessionID)
          // The user may have just lowered the limit below current usage.
          if (!compacted.has(sessionID) && !pending.has(sessionID)) {
            await maybeCompact(sessionID, { fallback: true })
          }
          return
        }
      }
    }

    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "context-limit",
        description:
          "设置当前会话的上下文上限（触发压缩的大小）/ Set this session's context limit, e.g. /context-limit 64k or /context-limit auto",
        execute: async ({ sessionID, prompt }: { sessionID: string; prompt?: { text?: string } }) => {
          const text = String(prompt?.text ?? "").trim()

          if (text === "debug") {
            const info = unwrap<SessionInfo>(await ctx.session.get({ sessionID }))
            const messages = unwrap<MessageInfo[]>(await ctx.session.context({ sessionID }))
            const usage = usageFromMessages(messages, info?.revert?.messageID)
            const entry = await loadLimit(sessionID, true)
            const step = usage ?? lastStep.get(sessionID)

            let listInfo: Record<string, unknown>
            try {
              const page = unwrap(await ctx.session.list({ directory: ctx.location?.directory, limit: 50 }))
              const sessions = asArray<SessionSummary>(page, ["sessions", "items"])
              listInfo = {
                count: sessions.length,
                ids: sessions.slice(0, 8).map((item) => item.id),
                found: sessions.some((item) => item.id === sessionID),
                meta: sessions
                  .filter((item) => item.metadata?.[META_KEY] != null)
                  .map((item) => ({ id: item.id, tokens: readLimit(item) })),
              }
            } catch (error) {
              listInfo = { error: String((error as Error)?.message ?? error) }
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
                  step: step?.messageID ?? null,
                  pending: pending.has(sessionID),
                  compacted: compacted.has(sessionID),
                  compactedStep: compactedStep.get(sessionID) ?? null,
                  checking: checking.has(sessionID),
                  lastCompactAt: lastCompactAt.get(sessionID) ?? null,
                  list: listInfo,
                }),
            })
            return
          }

          if (!text) {
            const entry = await loadLimit(sessionID, true)
            const current = entry.tokens == null ? "auto（模型默认 / model default）" : formatTokens(entry.tokens)
            const window = entry.window
              ? ` 模型窗口 / Model window: ${formatTokens(entry.window)}。`
              : ""
            await ctx.session.synthetic({
              sessionID,
              text: `当前上下文上限 / Current context limit: ${current}。${window}\n用法 / Usage: /context-limit <tokens|auto>（例如 / e.g. 64000、64k、128k）。`,
            })
            return
          }

          const value = parseLimit(text)
          if (value === undefined) {
            await ctx.session.synthetic({
              sessionID,
              text: `无法解析 / Cannot parse “${text}”。请使用 token 数或 auto / Use a token count (e.g. 64000, 64k, 0.5m, 6.4万) or auto.`,
            })
            return
          }

          if (value === null) {
            await writeLimit(sessionID, undefined)
            failures.delete(sessionID)
            await ctx.session.synthetic({
              sessionID,
              text: "已清除上下文上限，恢复使用模型自带的压缩阈值。 / Context limit cleared; using the model's default compaction threshold.",
            })
            return
          }

          const entry = await loadLimit(sessionID, true)
          const effective = clampLimit(value, entry.window)
          await writeLimit(sessionID, effective)
          failures.delete(sessionID)
          const clamped =
            effective !== value
              ? `（已从 / clamped from ${formatTokens(value)}）`
              : ""
          await ctx.session.synthetic({
            sessionID,
            text: `上下文上限已设为 / Context limit set to ${formatTokens(effective)} tokens${clamped}。之后每个步骤结束时，若上下文达到该大小就会请求压缩 / Compaction is requested after a step once usage reaches this size.`,
          })
          await maybeCompact(sessionID, { fallback: true }).catch((error) =>
            logError(`limit check failed for ${sessionID}`, error),
          )
        },
      })
    })

    const controller = new AbortController()

    function delay(ms: number) {
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms)
        function done() {
          controller.signal.removeEventListener("abort", done)
          clearTimeout(timer)
          resolve()
        }
        controller.signal.addEventListener("abort", done, { once: true })
      })
    }

    async function runEventLoop() {
      while (!controller.signal.aborted) {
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
            if (controller.signal.aborted) break
            eventsHealthy = true
            // Dispatch without awaiting so one slow handler (for example a
            // metadata-triggered fallback read) cannot delay later events such
            // as `session.compaction.ended`. Per-session guards inside
            // maybeCompact keep evaluations serialized.
            void handleEvent(event).catch((error) => {
              logError(`event handler failed for ${event.type}`, error)
            })
          }
        } catch (error) {
          if (!controller.signal.aborted) logError("event stream failed", error)
        }

        eventsHealthy = false
        if (controller.signal.aborted) break
        await delay(EVENT_RETRY_MS)
      }
    }

    void runEventLoop()

    const poll = setInterval(() => {
      void pollSessions().catch((error) => logError("poll failed", error))
    }, POLL_MS)

    return () => {
      controller.abort()
      clearInterval(poll)
    }
  },
})
