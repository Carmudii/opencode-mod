import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { capture } from "./api"

test("reads an authenticated snapshot for the selected device and surfaces server failures", async () => {
  const element = { label: "Save", identifier: "save", role: "button", x: 2, y: 4, width: 30, height: 20 }
  const snapshot = { image: "data:image/png;base64,AA==", width: 100, height: 200, elements: [element] }

  const api = OpenCode.make({
    baseUrl: "https://server.test",
    headers: { authorization: "Basic test" },
    // SAFETY: the generated client calls fetch with a URL and request options.
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)

      if (new Headers(init?.headers).get("authorization") !== "Basic test") return new Response(null, { status: 401 })

      if (url.pathname.endsWith("/devices")) return Response.json({ devices: [{ udid: "a+b", name: "Phone" }] })

      if (url.pathname !== "/api/experimental/ios-simulator/snapshot") return new Response(null, { status: 404 })

      if (url.searchParams.get("udid") === "broken") return Response.json({ ...snapshot, width: 0 })

      if (url.searchParams.get("udid") !== "a+b") return new Response(null, { status: 503 })

      return Response.json(snapshot)
    }) as typeof fetch,
  }).experimental.iosSimulator

  const signal = new AbortController().signal
  const list = await api.devices({ signal })
  expect(await capture(api, list.devices[0].udid, signal)).toEqual(snapshot)
  await expect(capture(api, "missing", signal)).rejects.toThrow()
  await expect(capture(api, "broken", signal)).rejects.toThrow("Invalid simulator screenshot")
})
