// OpenCode Desktop (Rune) GUI part for the OpenCode Context Limit plugin.
//
// Plain CommonJS: the desktop app loads the plugin folder described by
// plugin.toml and evaluates this file as the window half.
const plugin = require("@opencode/plugin")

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

/** Accepts either a Server.Resource / ServerResponse or a bare JSON body. */
function unwrapInfo(value) {
  if (!value || typeof value !== "object") return undefined
  const json = "json" in value ? value.json : value
  if (!json || typeof json !== "object") return undefined
  if ("data" in json && json.data && typeof json.data === "object") return json.data
  return json
}

function errorText(response) {
  if (!response) return "No response"
  const json = response.json
  let body
  if (json && typeof json === "object") {
    if (typeof json.message === "string") body = json.message
    else if (typeof json.error === "string") body = json.error
    else if (json.error && typeof json.error === "object") body = json.error.message || json.error._tag || json.error.code
  }
  return String(response.error || body || (response.text && String(response.text).trim().slice(0, 200)) || `HTTP ${response.status}`)
}

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Models = ctx.GetService("Models")
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")

  const changed = ctx.CreateSignal()
  /** sessionID -> bumped whenever that session's metadata changes */
  const metaRev = new Map()
  /** bumped when the server connection comes back so cached reads refetch */
  let epoch = 0
  let pill
  let command

  function sessionPath(sessionId) {
    return `/api/session/${Server.EncodeUri(sessionId)}`
  }

  function serverOptions(session) {
    return session && session.serverId ? { server: session.serverId } : undefined
  }

  function metaVersion(sessionId) {
    return `${epoch}:${metaRev.get(sessionId) || 0}`
  }

  function redraw() {
    changed.Fire()
    if (pill) pill.Refresh()
  }

  function bumpMeta(sessionId) {
    metaRev.set(sessionId, (metaRev.get(sessionId) || 0) + 1)
    Server.Invalidate(sessionPath(sessionId))
    redraw()
  }

  function modelWindow(session) {
    if (!session) return undefined
    const providerId = session.providerId || session.usageProviderId
    const modelId = session.modelId || session.usageModelId
    if (!providerId || !modelId) return undefined
    try {
      const info = Models.Get(providerId, modelId)
      const window = info && info.contextLimit
      return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined
    } catch {
      return undefined
    }
  }

  /** Same accounting as the server: the last step with tokens after the last finished compaction. */
  function usedTokens(session) {
    const usage = session && session.usage
    if (!usage) return 0
    return (
      (Number(usage.input) || 0) +
      (Number(usage.output) || 0) +
      (Number(usage.reasoning) || 0) +
      (Number(usage.cacheRead) || 0) +
      (Number(usage.cacheWrite) || 0)
    )
  }

  async function request(session, method, path, body) {
    const response = await Server.RequestAsync(method, path, body, serverOptions(session))
    if (!response || !response.ok) throw new Error(errorText(response))
    return response
  }

  async function apply(session, tokens) {
    try {
      const window = modelWindow(session)
      const effective = tokens == null ? null : clampLimit(tokens, window)
      const path = sessionPath(session.id)

      const current = await request(session, "GET", path)
      const info = unwrapInfo(current)
      const metadata = Object.assign({}, (info && info.metadata) || {})
      if (effective == null) delete metadata[META_KEY]
      else metadata[META_KEY] = { tokens: effective }

      await request(session, "PATCH", path, { metadata })
      bumpMeta(session.id)

      if (effective == null) Toast.Success(I18n.T("toast.cleared"))
      else Toast.Success(I18n.T("toast.setPrefix") + formatTokens(effective))
    } catch (error) {
      Toast.Error(I18n.T("toast.failed"), String((error && error.message) || error))
    }
  }

  async function ask(session, current) {
    const value = await Dialog.PromptAsync({
      title: I18n.T("prompt.title"),
      body: I18n.T("prompt.body"),
      placeholder: I18n.T("prompt.placeholder"),
      initial: current == null ? "" : String(current),
    })
    if (value == null) return

    const parsed = parseLimit(value)
    if (parsed === undefined) {
      Toast.Error(I18n.T("toast.invalid"), value)
      return
    }
    await apply(session, parsed)
  }

  async function compactNow(session) {
    try {
      await request(session, "POST", `${sessionPath(session.id)}/compact`, {})
      Toast.Info(I18n.T("toast.compact"))
    } catch (error) {
      Toast.Error(I18n.T("toast.compactFailed"), String((error && error.message) || error))
    }
  }

  pill = ctx.AddComposerPill({
    id: "limit",
    order: 20,
    show(props) {
      if (!props || !props.sessionId) return undefined
      const session = Sessions.Get(props.sessionId)
      if (!session) return undefined

      const resource = Server.Resource(sessionPath(session.id), metaVersion(session.id), serverOptions(session))
      const info = unwrapInfo(resource)
      const limit = readLimit(info)
      const window = modelWindow(session)
      const effective = limit == null ? undefined : clampLimit(limit, window)
      const used = usedTokens(session)
      const usedLabel = formatTokens(used)
      const prefix = I18n.T("pill.prefix")
      const autoWord = I18n.T("pill.autoWord")
      const currentWord = I18n.T("pill.current")

      const label =
        effective == null
          ? `${prefix} ${usedLabel}/${autoWord}`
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
          detail: value === effective ? currentWord : `${value.toLocaleString("en-US")} tokens`,
          run: () => void apply(session, value),
        })
      }

      rows.push({
        id: "custom",
        label: I18n.T("pill.custom"),
        detail: effective == null ? autoWord : `${effective.toLocaleString("en-US")} tokens`,
        run: () => void ask(session, effective),
      })
      rows.push({
        id: "default",
        label: I18n.T("pill.default"),
        detail: effective == null ? currentWord : undefined,
        run: () => void apply(session, null),
      })
      rows.push({
        id: "compact",
        label: I18n.T("pill.compactNow"),
        run: () => void compactNow(session),
      })

      return {
        label,
        tone,
        title: I18n.T("pill.label"),
        rows,
      }
    },
  })

  function registerCommand() {
    if (command) command.Withdraw()
    command = ctx.AddCommand({
      id: "set-limit",
      title: I18n.T("pill.label"),
      description: I18n.T("command.description"),
      group: I18n.T("group"),
      keywords: "context limit compact tokens",
      section: "session",
      requiresSession: true,
      run: async (input) => {
        const session = Sessions.Routed()
        if (!session) {
          Toast.Error(I18n.T("toast.noSession"))
          return
        }

        const argument = input == null ? "" : String(input).trim()
        if (argument) {
          const parsed = parseLimit(argument)
          if (parsed === undefined) {
            Toast.Error(I18n.T("toast.invalid"), argument)
            return
          }
          await apply(session, parsed)
          return
        }

        let current
        try {
          const response = await request(session, "GET", sessionPath(session.id))
          const info = unwrapInfo(response)
          const limit = readLimit(info)
          const window = modelWindow(session)
          current = limit == null ? undefined : clampLimit(limit, window)
        } catch {
          current = undefined
        }
        await ask(session, current)
      },
    })
  }

  registerCommand()

  Sessions.Changed.Connect(() => {
    redraw()
  })

  Server.OnEvent("session.metadata.updated", { allServers: true }).Connect((event) => {
    const sessionId = event && event.data ? event.data.sessionID : undefined
    if (sessionId) {
      metaRev.set(sessionId, (metaRev.get(sessionId) || 0) + 1)
      Server.Invalidate(sessionPath(sessionId))
    }
    redraw()
  })

  Server.OnEvent("session.usage.updated", { allServers: true }).Connect(() => {
    redraw()
  })

  Server.Connected.Connect(() => {
    epoch += 1
    redraw()
  })

  I18n.Changed.Connect(() => {
    redraw()
    registerCommand()
  })
})
