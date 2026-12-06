import { expect, test } from "bun:test"
import { locateVisualPatch, visualSamples } from "./visual-tracker"

function raster(width: number, height: number) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) }
}

const tile = raster(44, 24)

for (let y = 0; y < tile.height; y++) {
  for (let x = 0; x < tile.width; x++) {
    const at = 4 * (y * tile.width + x)
    tile.data[at] = (x * 19 + y * 31) % 256
    tile.data[at + 1] = (x * x + 5 * y) % 256
  }
}

function frame(positions: { x: number; y: number }[]) {
  const image = raster(128, 162)

  for (const pos of positions) {
    for (let j = 0; j < tile.height; j++) {
      const at = j * tile.width * 4
      image.data.set(tile.data.subarray(at, at + tile.width * 4), 4 * ((pos.y + j) * image.width + pos.x))
    }
  }

  return image
}

const start = { x: 40, y: 72 }

const samples = visualSamples(tile)!

test("a measured textured rectangle can move in either axis and reverse direction", () => {
  expect(samples.length).toBeGreaterThan(8)

  for (const offset of [
    { x: -7, y: 2 },
    { x: 1, y: -12 },
    { x: 2, y: 32 },
    { x: 34, y: 0 },
  ]) {
    const next = { x: start.x + offset.x, y: start.y + offset.y }
    expect(locateVisualPatch(frame([next]), tile, samples, start)).toEqual(next)
  }
})

test("ambiguous, absent, flat and implausibly distant patches do not move an outline", () => {
  expect(visualSamples(raster(84, 30))).toBeUndefined()
  expect(locateVisualPatch(frame([]), tile, samples, start)).toBeUndefined()
  expect(locateVisualPatch(frame([start, { x: start.x, y: 105 }]), tile, samples, start)).toBeUndefined()
  expect(locateVisualPatch(frame([{ x: start.x, y: start.y + 64 }]), tile, samples, start)).toBeUndefined()
})
