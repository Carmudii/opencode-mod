import { describe, expect, test } from "bun:test"
import { extend, fitsPng, markPath, normalizedPoint, type Mark } from "./annotation-drawing"

describe("saved screenshot drawing", () => {
  test("a responsive crop keeps marks in image coordinates and clamps drags outside the surface", () => {
    const small = { left: 10, top: 20, width: 100, height: 200 }
    const large = { left: 20, top: 40, width: 200, height: 400 }
    const a = normalizedPoint(35, 120, small)
    expect(a).toEqual(normalizedPoint(70, 240, large))
    expect(a).toEqual({ x: 0.25, y: 0.5 })
    const b = normalizedPoint(-100, 900, small)
    expect(markPath({ tool: "rectangle", points: [a, b] }, 400, 800)).toBe("M 100 400 H 0 V 800 H 100 Z")
  })

  test("arrow and rectangle replace the endpoint; pen preserves the trail", () => {
    const a = { x: 0, y: 0 },
      b = { x: 0.5, y: 0.5 },
      c = { x: 1, y: 0 }

    for (const tool of ["arrow", "rectangle", "freehand"] as const) {
      const mark = extend(extend({ tool, points: [a] }, b), c)
      expect(mark.points).toEqual(tool === "freehand" ? [a, b, c] : [a, c])
      expect(extend(mark, c)).toBe(mark)

      if (tool === "arrow") expect(markPath(mark, 100, 100)).toContain("L 100 0 M ")
    }
  })

  test("long freehand gestures retain bounded point history and their latest position", () => {
    let mark: Mark = { tool: "freehand", points: [{ x: 0, y: 0 }] }

    for (let i = 1; i <= 3000; i++) mark = extend(mark, { x: i / 3000, y: 1 })
    expect(mark.points.length).toBeLessThanOrEqual(2048)
    expect(mark.points[0]).toEqual({ x: 0, y: 0 })
    expect(mark.points.at(-1)).toEqual({ x: 1, y: 1 })
  })

  test("counts both the encoded attachment prefix and base64 padding", () => {
    const max = 3 * Math.floor((1048576 - "data:image/png;base64,".length) / 4)
    expect(fitsPng(max)).toBe(true)
    expect(fitsPng(max + 1)).toBe(false)
    expect(fitsPng(768 * 1024)).toBe(false)
    expect(fitsPng(0)).toBe(false)
  })
})
