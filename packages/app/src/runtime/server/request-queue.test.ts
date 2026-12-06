import { describe, expect, jest, test } from "bun:test"
import { createRequestQueue } from "./request-queue"
import type { RequestStallSnapshot } from "./request-queue-machine"

function setup(input?: {
  limit?: number
  slowLimit?: number
  stallMs?: number
  headersTimeoutMs?: number
  setupHeadersTimeoutMs?: number
  prefix?: string
}) {
  const pending: Array<{ url: string; signal: AbortSignal; resolve: () => void }> = []
  const logs: Array<{ message: string; data: RequestStallSnapshot }> = []
  let clock = 0

  const queue = createRequestQueue({
    limit: input?.limit ?? 2,
    slowLimit: input?.slowLimit,
    stallMs: input?.stallMs,
    headersTimeoutMs: input?.headersTimeoutMs,
    setupHeadersTimeoutMs: input?.setupHeadersTimeoutMs,
    prefix: () => input?.prefix ?? "",
    now: () => clock,
    log: (message, data) => logs.push({ message, data }),
    fetch: Object.assign(
      (resource: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const request = new Request(resource, init)
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
          pending.push({ url: request.url, signal: request.signal, resolve: () => resolve(new Response("ok")) })
        }),
      { preconnect() {} },
    ),
  })

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  return { queue, pending, logs, settle, tick: (ms: number) => (clock += ms) }
}

describe("createRequestQueue", () => {
  test("starts a free slot before the caller continues its synchronous work", async () => {
    const input = setup()
    const response = input.queue.fetch("http://server/api/session")
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/session"])
    expect(input.queue.inflight()).toBe(1)
    input.pending[0]!.resolve()
    await response
    expect(input.queue.inflight()).toBe(0)
  })

  test("releases a free slot without sending an already-aborted request", async () => {
    const input = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(input.queue.fetch("http://server/api/session", { signal: controller.signal })).rejects.toBeInstanceOf(
      DOMException,
    )
    expect(input.pending).toHaveLength(0)
    expect(input.queue.inflight()).toBe(0)
  })

  test("caps concurrent requests and starts queued ones as slots free up", async () => {
    const input = setup()
    const responses = ["/api/a", "/api/b", "/api/c"].map((path) => input.queue.fetch(`http://server${path}`))
    await input.settle()
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/a", "/api/b"])
    expect(input.queue.queued()).toBe(1)
    input.pending[0]!.resolve()
    await input.settle()
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/a", "/api/b", "/api/c"])
    input.pending.forEach((item) => item.resolve())
    await Promise.all(responses)
    expect(input.queue.inflight()).toBe(0)
  })

  test("slow endpoints hold at most their share of slots so small reads go first", async () => {
    const input = setup({ limit: 4, slowLimit: 2 })

    const paths = [
      "/api/vcs?location[directory]=%2Fa",
      "/api/vcs/diff?location[directory]=%2Fa",
      "/api/worktree",
      "/api/session/ses_1",
      "/api/vcsx",
    ]

    const responses = paths.map((path) => input.queue.fetch(`http://server${path}`))
    await input.settle()
    const started = () => input.pending.map((item) => new URL(item.url).pathname)
    // Two slow requests fill the slow share; the worktree read waits while the fast reads jump ahead.
    expect(started()).toEqual(["/api/vcs", "/api/vcs/diff", "/api/session/ses_1", "/api/vcsx"])
    expect(input.queue.inflight()).toBe(4)
    expect(input.queue.queued()).toBe(1)
    // A fast request finishing does not free a slow slot.
    input.pending[2]!.resolve()
    await input.settle()
    expect(started()).toEqual(["/api/vcs", "/api/vcs/diff", "/api/session/ses_1", "/api/vcsx"])
    input.pending[0]!.resolve()
    await input.settle()
    expect(started()).toEqual(["/api/vcs", "/api/vcs/diff", "/api/session/ses_1", "/api/vcsx", "/api/worktree"])
    input.pending.forEach((item) => item.resolve())
    await Promise.all(responses)
    expect(input.queue.inflight()).toBe(0)
  })

  test.each(["", "/temporary/lease"])(
    "stalled simulator captures leave room for Git and a terminal under %s",
    async (prefix) => {
      const { queue, pending, settle } = setup({ limit: 4, prefix })
      const api = `http://server${prefix}/api`
      const shots = Array.from({ length: 4 }, (_, i) => `${api}/experimental/ios-simulator/snapshot?udid=${i}`)
      const git = api + "/vcs/diff"
      const terminal = api + "/experimental/session/ses_test/terminal"
      const cancel = new AbortController()

      const results = Promise.allSettled([
        ...shots.map((url, i) => queue.fetch(url, { signal: i === 2 ? cancel.signal : undefined })),
        queue.fetch(git),
        queue.fetch(terminal, { method: "POST" }),
      ])

      try {
        expect(pending.map((item) => item.url)).toEqual([shots[0], shots[1], git, terminal])
        expect(queue.queued()).toBe(2)
        cancel.abort()
        pending[2]!.resolve()
        pending[3]!.resolve()
        await settle()
        expect(queue.inflight()).toBe(2)
        expect(queue.queued()).toBe(1)
        pending[0]!.resolve()
        await settle()
        expect(pending.at(-1)?.url).toBe(shots[3])
        expect(pending.some((item) => item.url === shots[2])).toBe(false)
      } finally {
        queue.dispose()
        await results
      }
    },
  )

  test.each(["catalogs", "mixed"])("Git and terminal setup progress while %s wait for a workspace", async (mode) => {
    const prefix = "/temporary/work"
    const { queue, pending, settle } = setup({ limit: 4, prefix })
    const api = "http://server" + prefix + "/api"
    const location = "?location%5Bdirectory%5D=%2Fproject"

    const reads =
      mode === "catalogs"
        ? ["/provider", "/model", "/integration", "/location", "/plugin"]
        : ["/experimental/ios-simulator/live-hierarchy", "/model", "/experimental/ios-simulator/live-frame", "/fs/list"]

    const started = () => pending.map((entry) => entry.url)

    const parked = Promise.allSettled([
      ...reads.map((path) => queue.fetch(api + path + location)),
      queue.fetch(api + "/session/ses_example/permission"),
      queue.fetch(api + "/session/ses_example/form"),
      queue.fetch(api + "/rpc/opencode.goal/get" + location, { method: "POST" }),
      queue.fetch(api + "/experimental/fs/watch" + location, { method: "POST" }),
    ])

    try {
      expect(started()).toEqual(reads.slice(0, 2).map((path) => api + path + location))
      const git = queue.fetch(api + "/vcs/diff" + location)
      expect(started().at(-1)).toBe(api + "/vcs/diff" + location)
      const status = queue.fetch(api + "/git-workspace/status" + location)
      const gitResults = Promise.allSettled([git, status])
      expect(queue.inflight()).toBe(3)

      for (const [method, path] of [
        ["GET", "/info"],
        ["GET", "/experimental/session/ses_example/terminal"],
        ["POST", "/experimental/session/ses_example/terminal"],
        ["GET", "/experimental/persistent-pty/pty_example/snapshot"],
        ["POST", "/experimental/persistent-pty/pty_example/connect-token"],
      ]) {
        const url = api + path + location
        const response = queue.fetch(url, { method })
        expect(started().at(-1)).toBe(url)
        expect(queue.inflight()).toBe(4)
        pending.at(-1)!.resolve()
        await response
      }

      pending[2]!.resolve()
      await settle()
      expect(started().at(-1)).toBe(api + "/git-workspace/status" + location)
      pending.at(-1)!.resolve()
      await gitResults
      expect(queue.inflight()).toBe(2)
    } finally {
      queue.dispose()
      await parked
    }
  })

  test("one requested review capture shares Watch while ordinary captures and competing reviews stay bounded", async () => {
    const prefix = "/temporary/work"
    const { queue, pending } = setup({ limit: 4, prefix })
    const api = "http://server" + prefix + "/api/experimental/ios-simulator/"
    const user = { headers: { Priority: "u=1" } }
    const shots = ["live-frame?udid=a", "live-hierarchy?udid=a", "snapshot?udid=a"]

    const results = Promise.allSettled([
      ...shots.map((path) => queue.fetch(api + path)),
      queue.fetch(api + "snapshot?udid=a&detail=full", user),
      queue.fetch(api + "snapshot?udid=b&detail=quick", user),
    ])

    try {
      expect(pending.map(({ url }) => url)).toEqual([
        api + shots[0],
        api + shots[1],
        api + "snapshot?udid=a&detail=full",
      ])
      const info = queue.fetch("http://server" + prefix + "/api/info")
      expect(queue.inflight()).toBe(4)
      expect(pending.at(-1)?.url).toBe("http://server" + prefix + "/api/info")
      pending.at(-1)!.resolve()
      await info
      expect(queue.queued()).toBe(2)
    } finally {
      queue.dispose()
      await results
    }
  })

  test("an unrelated stalled read cannot take the terminal's last slot during workspace startup", async () => {
    const { queue, pending } = setup({ limit: 4 })
    const api = "http://server/api"
    const requests = ["/provider", "/model", "/ordinary-a", "/ordinary-b"]
    const held = Promise.allSettled(requests.map((route) => queue.fetch(api + route)))

    try {
      expect(queue.inflight()).toBe(3)
      const info = queue.fetch(api + "/info")
      expect(pending.at(-1)?.url).toBe(api + "/info")
      pending.at(-1)!.resolve()
      await info
      const terminal = api + "/experimental/session/ses_test/terminal"
      const create = queue.fetch(terminal, { method: "POST" })
      expect(pending.at(-1)?.url).toBe(terminal)
      pending.at(-1)!.resolve()
      await create
      expect(queue.queued()).toBe(1)
    } finally {
      queue.dispose()
      await held
    }
  })

  test.each([true, false])(
    "a stalled group lets the first competing group start (workspace first: %s)",
    async (workspaceFirst) => {
      const { queue, pending, settle } = setup({ limit: 4 })
      const api = "http://server/api"
      const sim = "/experimental/ios-simulator/"
      const files = "/fs/list?location%5Bdirectory%5D=%2Fproject"
      const held = workspaceFirst ? ["/location", files] : [sim + "live-frame", sim + "live-hierarchy"]
      const next = workspaceFirst ? sim + "action" : files

      const results = Promise.allSettled([
        ...held.map((path) => queue.fetch(api + path)),
        queue.fetch(api + next, { method: workspaceFirst ? "POST" : "GET" }),
        queue.fetch(api + "/info"),
      ])

      try {
        expect(pending.map((item) => item.url)).toEqual([...held, next, "/info"].map((path) => api + path))

        if (workspaceFirst) {
          const frame = queue.fetch(api + sim + "live-frame")
          expect(queue.queued()).toBe(1)
          pending[2]!.resolve()
          await settle()
          expect(pending.at(-1)?.url).toBe(api + sim + "live-frame")
          pending.at(-1)!.resolve()
          await frame
        }
      } finally {
        queue.dispose()
        await results
      }
    },
  )

  test.each([true, false])(
    "a simulator input and its frame both start beside two stalled workspace reads (frame first: %s)",
    async (frameFirst) => {
      const prefix = "/temporary/lease"
      const { queue, pending, settle } = setup({ limit: 4, prefix })
      const api = "http://server" + prefix + "/api"
      const sim = api + "/experimental/ios-simulator/"
      const location = api + "/location"
      const files = api + "/fs/list?location%5Bdirectory%5D=%2Fproject"
      const frame = sim + "live-frame?udid=one"
      const input = sim + (frameFirst ? "pointer" : "action")
      const terminal = api + "/experimental/session/ses_test/terminal"
      const order = frameFirst ? [frame, input] : [input, frame]
      const send = (url: string) => queue.fetch(url, { method: url === input ? "POST" : "GET" })

      const results = Promise.allSettled([
        queue.fetch(location),
        queue.fetch(files),
        ...order.map(send),
        queue.fetch(sim + "system", { method: "POST" }),
        queue.fetch(sim + "snapshot"),
        queue.fetch(terminal),
      ])

      try {
        expect(pending.map((item) => item.url)).toEqual([location, files, ...order])
        expect(queue.inflight()).toBe(4)
        pending.find((item) => item.url === input)!.resolve()
        await settle()
        expect(pending.at(-1)?.url).toBe(terminal)
        expect(queue.queued()).toBe(2)
      } finally {
        queue.dispose()
        await results
      }
    },
  )

  test("Git reclaims every free slot when the last workspace read leaves", async () => {
    const { queue, pending, settle } = setup({ limit: 2, slowLimit: 2 })
    const cold = new AbortController()

    const results = Promise.allSettled([
      queue.fetch("http://server/api/provider", { signal: cold.signal }),
      queue.fetch("http://server/api/vcs"),
      queue.fetch("http://server/api/worktree"),
    ])

    try {
      expect(queue.inflight()).toBe(1)
      cold.abort()
      await settle()
      expect(pending.slice(1).map((entry) => entry.url)).toEqual([
        "http://server/api/vcs",
        "http://server/api/worktree",
      ])
      expect(queue.queued()).toBe(0)
    } finally {
      queue.dispose()
      await results
    }
  })

  test("Watch and Interact share simulator slots and dispatch waiting inputs in order", async () => {
    const { queue, pending, settle } = setup({ limit: 4 })
    const sim = "http://server/api/experimental/ios-simulator/"
    const watch = new AbortController()
    const frame = sim + "live-frame?udid=one"
    const tree = sim + "live-hierarchy?udid=one"
    const next = sim + "snapshot?udid=two"
    const first = sim + "pointer"
    const second = sim + "action"
    const info = "http://server/api/info"
    const git = "http://server/api/vcs"

    const results = Promise.allSettled([
      queue.fetch(frame),
      queue.fetch(tree, { signal: watch.signal }),
      queue.fetch(info),
      queue.fetch(git),
      queue.fetch(next),
      queue.fetch(first, { method: "POST" }),
      queue.fetch(second, { method: "POST" }),
    ])

    try {
      expect(pending.map((item) => item.url)).toEqual([frame, tree, info, git])
      watch.abort()
      await settle()
      expect(pending.at(-1)?.url).toBe(first)
      pending.at(-1)!.resolve()
      await settle()
      expect(pending.at(-1)?.url).toBe(second)
      pending.at(-1)!.resolve()
      await settle()
      expect(pending.at(-1)?.url).toBe(next)
    } finally {
      queue.dispose()
      await results
    }
  })

  test("writes, then navigation reads, take the next free slot in order without promoting history or indexes", async () => {
    const input = setup({ limit: 1 })

    const requests: [string, string][] = [
      ["GET", "/api/a"],
      ["GET", "/api/b"],
      ["GET", "/api/session/ses_1/message?cursor=older&order=desc"],
      ["GET", "/api/session/ses_1/message?limit=25&before=msg_1"],
      ["GET", "/api/session/ses_1/message?type=user&order=desc"],
      ["GET", "/api/session/ses_1/message?order=asc"],
      ["GET", "/api/session/ses_1/message/msg_1"],
      ["GET", "/api/session?limit=1"],
      ["GET", "/api/session/ses_1/message?limit=40&order=desc"],
      ["POST", "/api/session/ses_1/message"],
      ["GET", "/api/session?limit=2"],
      ["GET", "/api/session/ses_2/message"],
      ["DELETE", "/api/session/ses_2"],
      ["GET", "/api/session/ses_1"],
    ]

    const responses = requests.map(([method, path]) => input.queue.fetch(`http://server${path}`, { method }))
    await input.settle()

    for (const _ of requests) {
      input.pending.at(-1)?.resolve()
      await input.settle()
    }

    expect(input.pending.map((item) => new URL(item.url).pathname + new URL(item.url).search)).toEqual([
      "/api/a",
      "/api/session/ses_1/message",
      "/api/session/ses_2",
      "/api/session?limit=1",
      "/api/session/ses_1/message?limit=40&order=desc",
      "/api/session?limit=2",
      "/api/session/ses_2/message",
      "/api/b",
      "/api/session/ses_1/message?cursor=older&order=desc",
      "/api/session/ses_1/message?limit=25&before=msg_1",
      "/api/session/ses_1/message?type=user&order=desc",
      "/api/session/ses_1/message?order=asc",
      "/api/session/ses_1/message/msg_1",
      "/api/session/ses_1",
    ])
    await Promise.all(responses)
  })

  test("never counts the event stream against the budget", async () => {
    const input = setup({ limit: 1 })
    void input.queue.fetch("http://server/api/session")
    void input.queue.fetch("http://server/api/event")
    await input.settle()
    expect(input.pending.map((item) => new URL(item.url).pathname).toSorted()).toEqual(["/api/event", "/api/session"])
    expect(input.queue.inflight()).toBe(1)
  })

  test("never counts the event stream of a server under a path prefix against the budget", async () => {
    const input = setup({ limit: 1, prefix: "/opencode" })
    void input.queue.fetch("http://server/opencode/api/session")
    void input.queue.fetch("http://server/opencode/api/event")
    await input.settle()
    expect(input.pending.map((item) => new URL(item.url).pathname).toSorted()).toEqual([
      "/opencode/api/event",
      "/opencode/api/session",
    ])
    expect(input.queue.inflight()).toBe(1)
  })

  test("a queued request leaves without being sent as soon as its caller aborts, while every slot stays stuck", async () => {
    const input = setup({ limit: 1, stallMs: 5 })
    const controller = new AbortController()
    void input.queue.fetch("http://server/api/stuck").catch(() => undefined)
    const aborted = input.queue.fetch("http://server/api/second", { signal: controller.signal })
    expect(input.queue.queued()).toBe(1)
    controller.abort()
    await expect(aborted).rejects.toBeInstanceOf(DOMException)
    expect(input.queue.queued()).toBe(0)
    input.tick(1_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(input.logs).toEqual([])
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/stuck"])
  })

  test("an already-aborted request never joins a full queue", async () => {
    const input = setup({ limit: 1 })
    void input.queue.fetch("http://server/api/stuck").catch(() => undefined)
    await expect(input.queue.fetch("http://server/api/next", { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      DOMException,
    )
    expect(input.queue.queued()).toBe(0)
  })

  test("disposing cancels queued and in-flight requests and rejects later ones", async () => {
    const input = setup({ limit: 1 })
    const inflight = input.queue.fetch("http://server/api/a")
    const queued = input.queue.fetch("http://server/api/b")
    input.queue.dispose()
    const errors = await Promise.all([inflight, queued].map((request) => request.catch((cause: unknown) => cause)))
    expect(errors.map((error) => error instanceof DOMException && error.name)).toEqual(["AbortError", "AbortError"])
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/a"])
    expect(input.queue.inflight()).toBe(0)
    await expect(input.queue.fetch("http://server/api/c")).rejects.toBeInstanceOf(DOMException)
    expect(input.pending).toHaveLength(1)
  })

  test("a request the server never answers times out and frees its slot", async () => {
    const input = setup({ limit: 1, headersTimeoutMs: 10 })
    const dead = input.queue.fetch("http://server/api/dead")
    const next = input.queue.fetch("http://server/api/next")
    expect(input.queue.queued()).toBe(1)
    const error = await dead.catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(DOMException)
    expect(error instanceof DOMException && error.name).toBe("TimeoutError")
    expect(input.pending.map((item) => new URL(item.url).pathname)).toEqual(["/api/dead", "/api/next"])
    input.pending[1]!.resolve()
    await expect(next).resolves.toBeInstanceOf(Response)
    expect(input.queue.inflight()).toBe(0)
  })

  test("worktree creation gets the setup deadline while other worktree requests keep the normal one", async () => {
    const input = setup({ limit: 4, slowLimit: 4, headersTimeoutMs: 10, setupHeadersTimeoutMs: 200 })
    const create = input.queue.fetch("http://server/api/worktree?location[directory]=%2Fa", { method: "POST" })

    const others = [
      input.queue.fetch("http://server/api/worktree?location[directory]=%2Fa"),
      input.queue.fetch("http://server/api/worktree/refresh?location[directory]=%2Fa", { method: "POST" }),
      input.queue.fetch("http://server/api/worktree?location[directory]=%2Fa", { method: "DELETE" }),
    ]

    const errors = await Promise.all(others.map((request) => request.catch((cause: unknown) => cause)))
    expect(errors.map((error) => error instanceof DOMException && error.name)).toEqual([
      "TimeoutError",
      "TimeoutError",
      "TimeoutError",
    ])
    // Past the normal deadline, the create is still on the wire.
    expect(input.pending[0]!.signal.aborted).toBe(false)
    input.pending[0]!.resolve()
    await expect(create).resolves.toBeInstanceOf(Response)
    expect(input.queue.inflight()).toBe(0)
  })

  test("allows capture and resumed Watch to prepare XCTest while device discovery keeps its deadline", async () => {
    jest.useFakeTimers()
    const input = setup({ prefix: "/team", limit: 6 })
    const api = "http://server/team/api/experimental/ios-simulator/"
    const cancel = new AbortController()

    try {
      const calls = [
        input.queue.fetch(api + "snapshot?detail=full"),
        input.queue.fetch(api + "live-hierarchy", { signal: cancel.signal }),
        input.queue.fetch(api + "live-hierarchy?after=old-generation"),
        input.queue.fetch(api + "devices"),
      ]

      const results = Promise.allSettled(calls)
      jest.advanceTimersByTime(60_000)
      expect(input.pending.map((item) => item.signal.aborted)).toEqual([false, false, false, true])
      cancel.abort()
      expect(input.pending[1]!.signal.reason?.name).toBe("AbortError")
      input.pending[0]!.resolve()
      input.pending[2]!.resolve()
      expect((await results).map((item) => item.status)).toEqual(["fulfilled", "rejected", "fulfilled", "rejected"])
    } finally {
      input.queue.dispose()
      jest.useRealTimers()
    }
  })

  test("bounds native simulator input and rotation through cold startup and preserves cancellation", async () => {
    jest.useFakeTimers()
    const input = setup({ limit: 10, prefix: "/opencode" })
    const url = "http://server/opencode/api/experimental/ios-simulator/action"
    const text = (value: string) => JSON.stringify({ udid: "phone", action: { type: "inputText", text: value } })

    const post = (url: string, body: BodyInit, signal?: AbortSignal) =>
      input.queue.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal })

    const cancel = new AbortController()

    try {
      const calls = [
        post(url, text("café")),
        post(url, text("雪")),
        post(url, text("🙂"), cancel.signal),
        post(url, text("plain")),
        post(url, JSON.stringify({ udid: "phone", action: { type: "key", key: "Enter" } })),
        post("http://server/opencode/api/other", text("雪")),
        post(url, new Blob([text("雪")]).stream()),
        post(
          url.replace("/action", "/system"),
          JSON.stringify({ command: { action: "orientation", value: "landscapeLeft" } }),
        ),
        post(url.replace("/action", "/system"), JSON.stringify({ command: { action: "screenshot" } })),
      ]

      const results = Promise.allSettled(calls)
      jest.advanceTimersByTime(59_999)
      expect(input.pending.every((request) => !request.signal.aborted)).toBe(true)
      jest.advanceTimersByTime(1)
      expect(input.pending.map((request) => request.signal.aborted)).toEqual([
        false,
        false,
        false,
        false,
        false,
        true,
        true,
        false,
        true,
      ])
      cancel.abort()
      expect(input.pending[2]!.signal.reason?.name).toBe("AbortError")
      jest.advanceTimersByTime(65_000)
      input.pending[0]!.resolve()
      await expect(calls[0]).resolves.toBeInstanceOf(Response)
      jest.advanceTimersByTime(264_999)
      expect(input.pending[1]!.signal.aborted).toBe(false)
      jest.advanceTimersByTime(1)
      expect(input.pending[1]!.signal.reason?.name).toBe("TimeoutError")
      expect((await results).filter((result) => result.status === "fulfilled")).toHaveLength(1)
      expect(input.pending).toHaveLength(calls.length)
      expect(input.queue.inflight()).toBe(0)
    } finally {
      input.queue.dispose()
      jest.useRealTimers()
    }
  })

  test("caller aborts still reach the underlying request", async () => {
    const input = setup({ limit: 1 })
    const controller = new AbortController()
    const request = input.queue.fetch("http://server/api/slow", { signal: controller.signal })
    await input.settle()
    expect(input.pending[0]!.signal.aborted).toBe(false)
    controller.abort()
    expect(input.pending[0]!.signal.aborted).toBe(true)
    await expect(request).rejects.toBeInstanceOf(DOMException)
    expect(input.queue.inflight()).toBe(0)
  })

  test("closing the native video panel aborts the fetch body after headers have arrived", async () => {
    const input = setup()
    const controller = new AbortController()
    const response = input.queue.fetch("http://server/api/experimental/ios-simulator/live-frames?udid=one", {
      signal: controller.signal,
    })
    input.pending[0]!.resolve()
    await response
    expect(input.queue.inflight()).toBe(0)
    controller.abort()
    expect(input.pending[0]!.signal.aborted).toBe(true)
  })

  test("gives simulator build, install and relaunch the setup budget while status keeps the regular deadline", async () => {
    jest.useFakeTimers()
    const input = setup({ prefix: "/team", limit: 6, slowLimit: 6 })
    try {
      const calls = ["build", "install", "relaunch", "inspectorStatus"].map((action) =>
        input.queue.fetch("http://server/team/api/experimental/ios-project/run", {
          method: "POST",
          body: JSON.stringify({ sessionID: "ses_test", command: { action } }),
        }),
      )
      const results = Promise.allSettled(calls)
      jest.advanceTimersByTime(161_189)
      expect(input.pending.map((request) => request.signal.aborted)).toEqual([false, false, false, true])
      input.pending.forEach((request) => request.resolve())
      expect((await results).filter((result) => result.status === "fulfilled")).toHaveLength(3)
    } finally {
      input.queue.dispose()
      jest.useRealTimers()
    }
  })

  test("a burst that drains promptly is not thrashing", async () => {
    const input = setup({ stallMs: 5 })
    const responses = Array.from({ length: 12 }, (_, index) => input.queue.fetch(`http://server/api/${index}`))
    await input.settle()
    expect(input.queue.queued()).toBe(10)

    // Drain two at a time before the stall threshold elapses.
    for (let round = 0; round < 6; round++) {
      input.pending.splice(0).forEach((item) => item.resolve())
      await input.settle()
    }

    await Promise.all(responses)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(input.logs).toEqual([])
  })

  test("logs what is in flight and queued once per burst after requests stall", async () => {
    const input = setup({ stallMs: 5 })
    input.queue.fetch("http://server/api/worktree?location[directory]=%2Fa").catch(() => undefined)
    input.tick(50)
    input.queue.fetch("http://server/api/worktree?location[directory]=%2Fb").catch(() => undefined)
    input.tick(50)
    input.queue.fetch("http://server/api/worktree?location[directory]=%2Fc").catch(() => undefined)
    input.tick(100)
    input.queue.fetch("http://server/api/info").catch(() => undefined)
    expect(input.logs).toEqual([])
    input.tick(2_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(input.logs).toEqual([
      {
        message: "server thrashing detected",
        data: {
          limit: 2,
          inflight: [
            { method: "GET", url: "http://server/api/worktree?location[directory]=%2Fa", ms: 2_200 },
            { method: "GET", url: "http://server/api/worktree?location[directory]=%2Fb", ms: 2_150 },
          ],
          queued: [
            { method: "GET", url: "http://server/api/worktree?location[directory]=%2Fc", ms: 2_100 },
            { method: "GET", url: "http://server/api/info", ms: 2_000 },
          ],
        },
      },
    ])
    // Still stalled within the rate limit: no repeat.
    input.tick(2_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(input.logs).toHaveLength(1)
    input.tick(10_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(input.logs).toHaveLength(2)
  })
})
