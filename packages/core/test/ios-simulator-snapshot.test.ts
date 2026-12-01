import { expect, test } from "bun:test"
import { readSnapshot, snapshotElements, snapshotScreen } from "../src/ios-simulator"

test("pairs AX screen points with a screenshot in the same orientation", () => {
  const root = { attributes: { bounds: "[0,0][393,852]" } }
  expect(snapshotScreen(root, 1179, 2556)).toEqual({ x: 0, y: 0, width: 393, height: 852 })
  expect(() => snapshotScreen(root, 2556, 1179)).toThrow("Screenshot dimensions changed")
})

test("full hierarchy exposes measured anonymous ancestors by native path", () => {
  const root: Parameters<typeof snapshotElements>[0] = {
    attributes: { bounds: "[0,0][40,40]" },
    children: [{ attributes: { bounds: "[1,2][5,6]", role: "AXButton" } }, { attributes: { bounds: "[2,3][6,7]" } }],
  }
  const full = Array.from(snapshotElements(root, "full"))
  expect(full.map((node) => node.path)).toEqual([[], [0]])
  expect(full[0]).toMatchObject({ width: 40, height: 40, label: "", role: "", identifier: "" })
  expect(full[1].role).toBe("AXButton")
  expect(Array.from(snapshotElements(root, "quick")).map((node) => node.path)).toEqual([[0]])
})

test("returns the image paired with the requested native tree and preserves its provenance", async () => {
  const calls: string[] = []
  const capture: NonNullable<Parameters<typeof readSnapshot>[4]> = async (target, _, detail = "full") => {
    calls.push(target + "/" + detail)
    return { root: { attributes: { role: detail } }, png: Buffer.from(detail) }
  }
  const signal = new AbortController().signal
  for (const detail of ["full", "quick"] as const) {
    expect(await readSnapshot("phone", detail, false, signal, capture)).toEqual({
      root: { attributes: { role: detail } },
      png: Buffer.from(detail),
      hierarchyKind: detail === "full" ? "full" : "accessibility",
    })
  }
  expect(calls).toEqual(["phone/full", "phone/quick"])
})

test("a strict basic request keeps its error and a legacy quick request can recover with full", async () => {
  const calls: string[] = []
  const capture: NonNullable<Parameters<typeof readSnapshot>[4]> = async (_, __, detail = "full") => {
    calls.push(detail)
    if (detail === "quick") throw new Error("Accessibility snapshot unavailable")
    return { root: { attributes: {} }, png: Buffer.from("full") }
  }
  const signal = new AbortController().signal
  await expect(readSnapshot("phone", "quick", false, signal, capture)).rejects.toThrow(
    "Accessibility snapshot unavailable",
  )
  expect(calls).toEqual(["quick"])
  const shot = await readSnapshot("phone", "quick", true, signal, capture)
  expect(shot.hierarchyKind).toBe("full")
  expect(calls).toEqual(["quick", "quick", "full"])
})

test("cancelling during acquisition drops the result and never starts a fallback", async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const capture: NonNullable<Parameters<typeof readSnapshot>[4]> = async (_, signal, detail = "full") => {
    expect(signal).toBe(controller.signal)
    calls.push(detail)
    controller.abort()
    return { root: { attributes: {} }, png: Buffer.from("late") }
  }
  await expect(readSnapshot("phone", "quick", true, controller.signal, capture)).rejects.toHaveProperty(
    "name",
    "AbortError",
  )
  await expect(readSnapshot("phone", "full", true, controller.signal, capture)).rejects.toHaveProperty(
    "name",
    "AbortError",
  )
  expect(calls).toEqual(["quick"])
})
