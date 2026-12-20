import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

mock.module("@opencode/plugin", () => ({
  Plugin: { define: (definition) => definition },
  defineWindow: (setup) => ({ setup }),
}))

const serverPlugin = (await import("../server.ts")).default
const guiPlugin = (await import("../gui/init.js")).default

const realNow = Date.now
let now = realNow()

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeSession(id, overrides = {}) {
  return {
    id,
    metadata: {},
    model: { providerID: "p", id: "m" },
    time: { created: 1, updated: 1, busy: 1, idle: 2 },
    ...overrides,
  }
}

function createServerCtx(initialSessions) {
  const sessions = new Map(initialSessions.map((session) => [session.id, session]))
  const messages = new Map()
  const compactCalls = []
  const synthetic = []
  const commands = []
  const queue = []
  let stopped = false

  const ctx = {
    location: { directory: "/project" },
    session: {
      get: async ({ sessionID }) => ({ data: sessions.get(sessionID) }),
      context: async ({ sessionID }) => ({ data: messages.get(sessionID) || [] }),
      list: async () => ({ data: [...sessions.values()] }),
      update: async ({ sessionID, metadata }) => {
        const info = sessions.get(sessionID)
        info.metadata = metadata
        return { data: info }
      },
      compact: async (input) => {
        compactCalls.push(input)
        return { data: { id: "inbox" } }
      },
      synthetic: async (input) => {
        synthetic.push(input.text)
        return { data: {} }
      },
    },
    model: {
      list: async () => ({
        data: [{ providerID: "p", id: "m", modelID: "m", limit: { context: 200_000 } }],
      }),
    },
    command: {
      transform: async (callback) => {
        callback({ add: (command) => commands.push(command) })
      },
    },
    event: {
      subscribe: async function* (options) {
        options.signal.addEventListener("abort", () => {
          stopped = true
        })
        while (!stopped) {
          if (queue.length) {
            yield queue.shift()
            continue
          }
          await tick(2)
        }
      },
    },
  }

  return {
    ctx,
    sessions,
    messages,
    compactCalls,
    synthetic,
    commands,
    push(event) {
      queue.push(event)
      return tick(10)
    },
    async start() {
      return serverPlugin.setup(ctx)
    },
  }
}

const usage = (n) => ({ input: n, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

beforeEach(() => {
  now = realNow()
  Date.now = () => now
})

afterEach(() => {
  Date.now = realNow
})

describe("server plugin", () => {
  test("sets a limit from the slash command and compacts once per step", async () => {
    const fake = createServerCtx([makeSession("s1")])
    const stop = await fake.start()
    try {
      await fake.commands[0].execute({ sessionID: "s1", prompt: { text: "64k" } })
      expect(fake.sessions.get("s1").metadata["context-limit"]).toEqual({ tokens: 64_000 })

      await fake.push({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: "a1", tokens: usage(70_000) },
      })
      expect(fake.compactCalls).toEqual([{ sessionID: "s1", delivery: "queue" }])

      // Same step reported again: no second request.
      await fake.push({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: "a1", tokens: usage(70_000) },
      })
      expect(fake.compactCalls.length).toBe(1)
    } finally {
      stop()
    }
  })

  test("does not queue a duplicate when compaction is still waiting behind a busy turn", async () => {
    const fake = createServerCtx([makeSession("s1")])
    const stop = await fake.start()
    try {
      await fake.commands[0].execute({ sessionID: "s1", prompt: { text: "64k" } })
      await fake.push({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: "a1", tokens: usage(70_000) },
      })
      expect(fake.compactCalls.length).toBe(1)

      // Long tool call: far past PENDING_TIMEOUT_MS, session still busy.
      now += 300_000
      fake.sessions.get("s1").time = { created: 1, updated: now, busy: now, idle: 2 }
      await fake.push({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: "a1", tokens: usage(70_000) },
      })
      expect(fake.compactCalls.length).toBe(1)
      expect(fake.sessions.get("s1").time.busy).toBe(now)

      // Compaction actually completed while we were checking.
      fake.sessions.get("s1").time = { created: 1, updated: now, busy: 2, idle: now }
      fake.messages.set("s1", [
        { id: "a1", type: "assistant", tokens: usage(70_000) },
        { id: "c1", type: "compaction", status: "completed", time: { created: now - 1_000 } },
      ])
      now += 300_000
      await fake.push({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: "a1", tokens: usage(70_000) },
      })
      expect(fake.compactCalls.length).toBe(1)
    } finally {
      stop()
    }
  })

  test("backs off and stops automatic retries after repeated compaction failures", async () => {
    const fake = createServerCtx([makeSession("s1")])
    const stop = await fake.start()
    try {
      await fake.commands[0].execute({ sessionID: "s1", prompt: { text: "64k" } })
      const step = (id) => ({
        type: "session.step.ended",
        data: { sessionID: "s1", assistantMessageID: id, tokens: usage(70_000) },
      })

      await fake.push(step("a1"))
      expect(fake.compactCalls.length).toBe(1)

      for (let attempt = 2; attempt <= 4; attempt++) {
        await fake.push({ type: "session.compaction.failed", data: { sessionID: "s1" } })
        now += 1_000_000
        await fake.push(step(`a${attempt}`))
      }
      // 3 requests total (1 initial + 2 retries); the 4th is paused.
      expect(fake.compactCalls.length).toBe(3)

      // A new turn resets the failure counter.
      await fake.push({ type: "session.execution.started", data: { sessionID: "s1" } })
      now += 1_000_000
      await fake.push(step("a5"))
      expect(fake.compactCalls.length).toBe(4)
    } finally {
      stop()
    }
  })

  test("returns a bilingual status for an empty command", async () => {
    const fake = createServerCtx([makeSession("s1")])
    const stop = await fake.start()
    try {
      await fake.commands[0].execute({ sessionID: "s1", prompt: { text: "" } })
      expect(fake.synthetic.at(-1)).toContain("Current context limit")
      expect(fake.synthetic.at(-1)).toContain("当前上下文上限")
    } finally {
      stop()
    }
  })
})

describe("GUI plugin", () => {
  function createGuiCtx({ sessions = [], resource = { status: "ready", json: { data: { id: "s1", metadata: {} } } } } = {}) {
    const signal = () => ({
      connections: [],
      Connect(fn) {
        this.connections.push(fn)
        return { Disconnect() {} }
      },
      Fire() {
        for (const fn of this.connections) fn()
      },
      Version: () => 1,
    })
    const toasts = []
    const services = {
      Sessions: {
        Get: (id, server) => sessions.find((s) => s.id === id && (!server || s.serverId === server)) || null,
        List: (options) => sessions.filter((s) => !options || options.server === "*" || s.serverId === options.server),
        Routed: () => sessions[0] || null,
        Changed: signal(),
      },
      Models: {
        Get: () => ({ contextLimit: 200_000 }),
        Changed: signal(),
      },
      Server: {
        EncodeUri: (text) => encodeURIComponent(text),
        Resource: () => resource,
        RequestAsync: async () => ({ ok: true, status: 200, json: {} }),
        Invalidate: () => {},
        OnEvent: () => signal(),
        Connected: signal(),
      },
      Dialog: { PromptAsync: async () => null },
      Toast: {
        Info: (title) => toasts.push(["info", title]),
        Success: (title) => toasts.push(["success", title]),
        Error: (title, description) => toasts.push(["error", title, description]),
      },
      I18n: {
        T: (key) => key,
        Changed: signal(),
      },
    }
    const pillHolder = {}
    const ctx = {
      GetService: (name) => services[name],
      CreateSignal: signal,
      AddComposerPill: (spec) => {
        pillHolder.spec = spec
        return { Withdraw() {}, Refresh() {} }
      },
      AddCommand: (spec) => ({ spec, Withdraw() {} }),
    }
    return { ctx, pillHolder, toasts }
  }

  test("shows the confirmed auto limit and presets", () => {
    const fake = createGuiCtx({
      sessions: [{ id: "s1", serverId: "local", usage: { input: 12_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }],
    })
    guiPlugin.setup(fake.ctx)
    const view = fake.pillHolder.spec.show({ sessionId: "s1", directory: "/p" })
    expect(view.label).toBe("pill.prefix 12k/pill.autoWord")
    expect(view.rows.some((row) => row.id === "set-64000")).toBe(true)
    expect(view.rows.at(-1).id).toBe("compact")
  })

  test("does not claim auto while the metadata read is still loading", () => {
    const fake = createGuiCtx({
      sessions: [{ id: "s1", serverId: "local", usage: { input: 12_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }],
      resource: { status: "loading" },
    })
    guiPlugin.setup(fake.ctx)
    const view = fake.pillHolder.spec.show({ sessionId: "s1", directory: "/p" })
    expect(view.label).toBe("pill.prefix 12k/pill.unknown")
  })

  test("finds a session held by another connected server", () => {
    const fake = createGuiCtx({
      sessions: [{ id: "s9", serverId: "remote", usage: { input: 500, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }],
      resource: { status: "ready", json: { data: { id: "s9", metadata: { "context-limit": { tokens: 64_000 } } } } },
    })
    guiPlugin.setup(fake.ctx)
    const view = fake.pillHolder.spec.show({ sessionId: "s9", directory: "/p" })
    expect(view.label).toBe("pill.prefix 500/64k")
  })
})
