import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { capture, conflictingCells, confirmedMetadata, settledCapture } from "./api"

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

test("post-scroll Capture discards metadata collected between different carousel observations", async () => {
  const controller = new AbortController()
  const frames = [165, 132, 85, 85, 85, 132]
  let reads = 0

  const read = async () => {
    const x = frames[reads++]

    return {
      image: "image-" + x,
      width: 402,
      height: 874,
      elements: [{ label: "Running Trade", identifier: "cell", role: "Image", x, y: 376, width: 48, height: 44 }],
    }
  }

  const shot = await settledCapture(read, controller.signal)
  expect(reads).toBe(4)
  expect(shot.image).toBe("image-85")
  const metadata = async () => ({ x: shot.elements[0].x })
  expect(await confirmedMetadata(shot, metadata, read, controller.signal)).toEqual({ x: 85 })
  expect(await confirmedMetadata(shot, metadata, read, controller.signal)).toBeUndefined()
})

test("a ticking screen falls back to its latest AX geometry; canceled metadata cannot publish", async () => {
  let counter = 0
  const controller = new AbortController()

  const read = async () => ({
    image: "tick-" + ++counter,
    width: 402,
    height: 874,
    elements: [{ label: String(counter), identifier: "timer", role: "Text", x: 0, y: 0, width: 16, height: 12 }],
  })

  const shot = await settledCapture(read, controller.signal)
  expect(shot.elements[0].label).toBe("2")
  expect(await confirmedMetadata(shot, async () => "unpaired SDK geometry", read, controller.signal)).toBeUndefined()
  await expect(
    confirmedMetadata(
      shot,
      async () => {
        controller.abort()

        return "late SDK geometry"
      },
      read,
      controller.signal,
    ),
  ).rejects.toThrow()
  expect(counter).toBe(3)
})

test("late UIKit metadata cannot replace a recycled carousel item with a different label", () => {
  const cell = { path: [0, 1], identifier: "item", label: "New", x: 0, y: 10, width: 100, height: 30 }
  const snapshot = { width: 100, height: 200, elements: [{ ...cell, role: "XCUIElementTypeCell" }] }
  const layer = { ...cell, role: "UICollectionViewCell" }
  expect(conflictingCells(snapshot, { ...snapshot, elements: [{ ...layer, label: "Old" }] })).toBe(true)
  expect(conflictingCells(snapshot, { ...snapshot, elements: [layer] })).toBe(false)
  expect(conflictingCells(snapshot, { ...snapshot, elements: [{ ...layer, path: [0, 2], label: "Old" }] })).toBe(false)
})
