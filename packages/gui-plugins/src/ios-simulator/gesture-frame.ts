import { matchesCalibratedSize, type Picture } from "./live-frame"

type Point = { x: number; y: number }

// The passive encoder can scale or recompress a screen. Compare only on input,
// including the target neighborhoods so a small control is not averaged away.
export async function corresponding(
  before: Picture,
  after: Picture,
  targets: Point[],
  decode: (frame: Picture) => Promise<HTMLImageElement>,
  sameOrientation: boolean,
  matchVideoScale = false,
) {
  if (!matchesCalibratedSize(before, after)) return false

  if (before.image === after.image) return before.imageWidth === after.imageWidth
  const localWidth = Math.max(1, Math.min(32, Math.round(Math.min(before.imageWidth, after.imageWidth) * 0.08)))

  const localHeight = Math.max(
    1,
    Math.min(32, Math.round(Math.min(before.imageWidth / before.aspect, after.imageWidth / after.aspect) * 0.08)),
  )

  const side = 48

  const samples = await Promise.all(
    [before, after].map(async (frame) => {
      const decoded = await decode(frame)

      if (decoded.naturalWidth !== frame.imageWidth || decoded.naturalHeight !== frame.imageHeight) return

      // The video encoder scales the entire screen before encoding. Cropping
      // the full-size still first shifts thin strokes onto a different pixel grid.
      const w = matchVideoScale ? before.imageWidth : frame.imageWidth
      const h = matchVideoScale ? before.imageHeight : frame.imageHeight
      let image: HTMLImageElement | HTMLCanvasElement = decoded

      if (frame.imageWidth !== w || frame.imageHeight !== h) {
        const scaled = document.createElement("canvas")
        scaled.width = w
        scaled.height = h
        const ctx = scaled.getContext("2d")

        if (!ctx) return
        ctx.imageSmoothingQuality = "high"
        ctx.drawImage(decoded, 0, 0, w, h)
        image = scaled
      }

      const canvas = document.createElement("canvas")
      canvas.width = side
      canvas.height = side + localHeight * targets.length
      const context = canvas.getContext("2d", { willReadFrequently: true })

      if (!context) return
      context.imageSmoothingQuality = "high"
      context.drawImage(image, 0, 0, side, side)

      for (const [i, point] of targets.entries()) {
        const sw = w * 0.08
        const sh = h * 0.08
        context.drawImage(
          image,
          Math.max(0, Math.min(w - sw, point.x * w - sw / 2)),
          Math.max(0, Math.min(h - sh, point.y * h - sh / 2)),
          sw,
          sh,
          0,
          side + localHeight * i,
          localWidth,
          localHeight,
        )
      }

      return context.getImageData(0, 0, canvas.width, canvas.height).data
    }),
  )

  const [a, b] = samples

  if (!a || !b) return false

  const difference = (i: number, j: number) =>
    (Math.abs(a[i * 4] - b[j * 4]) + Math.abs(a[i * 4 + 1] - b[j * 4 + 1]) + Math.abs(a[i * 4 + 2] - b[j * 4 + 2])) / 3

  // Limit each cell's vote so a blinking badge cannot dominate the fixed landmarks.
  const pixels = side * side
  let aligned = 0
  let changedCells = 0
  let reversed = 0
  let quarter = 0
  let threeQuarters = 0
  const square = Math.abs(before.aspect - 1) < 0.02

  for (let i = 0; i < pixels; i++) {
    const upright = difference(i, i)

    if (upright > 48) changedCells++
    aligned += Math.min(48, upright)
    reversed += Math.min(48, difference(i, pixels - 1 - i))

    if (square) {
      const rotated = (i % side) * side + side - 1 - Math.floor(i / side)
      quarter += Math.min(48, difference(i, rotated))
      threeQuarters += Math.min(48, difference(i, pixels - 1 - rotated))
    }
  }

  const error = aligned / pixels
  const alternate = (square ? Math.min(reversed, quarter, threeQuarters) : reversed) / pixels

  const needsLandmarks = error > 10 || alternate + 0.15 < error || (error > 1.5 && alternate <= error * 1.15)

  if (needsLandmarks) {
    // With a matching native orientation measurement, local landmarks can
    // establish alignment across an animation outside the requested touch.
    if (!sameOrientation || square || !alignedLandmarks(a, side, difference)) return false
  }

  // Score small neighborhoods separately. A changed button at the intended point
  // must not disappear into the screen-wide average; isolated JPEG noise may.
  for (let n = 0; n < targets.length; n++) {
    const sums = [0, 0, 0, 0]
    const counts = [0, 0, 0, 0]

    for (let y = 0; y < localHeight; y++) {
      for (let x = 0; x < localWidth; x++) {
        const i = (side + n * localHeight + y) * side + x
        const block = Number(x * 2 >= localWidth) + 2 * Number(y * 2 >= localHeight)
        sums[block] += Math.min(100, difference(i, i))
        counts[block]++
      }
    }

    const closePixels =
      sums.every((sum, i) => sum <= counts[i] * 10) &&
      sums.reduce((total, sum) => total + sum, 0) <= localWidth * localHeight * 6

    const offset = (side + n * localHeight) * side
    const compareFaintDetail = sameOrientation && closePixels
    const whole = localStructure(a, b, side, offset, localWidth, localHeight, compareFaintDetail)
    const width = Math.ceil(localWidth / 2)
    const height = Math.ceil(localHeight / 2)
    const x = touchWindow(targets[n].x, localWidth, width)
    const y = touchWindow(targets[n].y, localHeight, height)
    const touch = localStructure(a, b, side, offset + y * side + x, width, height, compareFaintDetail)

    if (whole === "different" || touch === "different") return false

    if (!closePixels && !sameOrientation) return false

    // Between scale marks the center can be solid. It needs both matching
    // geometry in the surrounding crop and close colors throughout the center.
    if (sameOrientation && (!closePixels || needsLandmarks || changedCells > side)) {
      const matchingCenter = touch === "match" || (touch === "matchingFill" && closePixels)

      if (!matchingCenter) return false

      if (whole === "match") continue

      // The empty end of a text field can fill the entire 8% crop. Require
      // nearly identical colors there and a stable edge in the surrounding
      // one-sixth screen patch, using the already sampled screen grid.
      if (whole !== "matchingFill" || touch !== "matchingFill" || !closePixels) return false
      const local = patchStatistics(a, b, side, offset, localWidth, localHeight, 2)

      if (!local || local.meanDifference > 2 || local.peakDifference > 4) return false
      const span = side / 6
      const start = (value: number) => Math.max(0, Math.min(side - span, Math.round(value * side) - span / 2))
      const origin = start(targets[n].y) * side + start(targets[n].x)
      const nearby = patchStatistics(a, b, side, origin, span, span, 2)

      if (!nearby || nearby.minVariance < 12 ** 2 || !nearby.aligned || nearby.peakDifference > 8) return false
    }
  }

  return true
}

function touchWindow(point: number, size: number, window: number) {
  // The original 8% crop is clamped to the screen at the outer edges.
  const origin = Math.max(0, Math.min(0.92, point - 0.04))

  return Math.max(0, Math.min(size - window, Math.round(((point - origin) / 0.08) * size - window / 2)))
}

function localStructure(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  stride: number,
  offset: number,
  width: number,
  height: number,
  compareFaintDetail: boolean,
) {
  const fine = patchStatistics(a, b, stride, offset, width, height, 2)

  if (!fine) return "flat"

  if (fine.meanDifference > 16) return "different"

  if (fine.maxVariance >= 12 ** 2 && fine.aligned) return "match"

  // A faint glyph can fall below the fine-scale noise floor in either JPEG.
  // Check its shape at the same coordinates after averaging nine fine blocks.
  // Bound the fine error as well, so smoothing cannot hide a moved stroke.
  if (compareFaintDetail && fine.minVariance < 12 ** 2 && fine.peakDifference <= 16) {
    const coarse = patchStatistics(a, b, stride, offset, width, height, 6)

    if (coarse && coarse.minVariance >= 4 ** 2 && coarse.peakDifference <= 8 && coarse.aligned) return "match"
  }

  if (fine.maxVariance < 12 ** 2) return fine.peakDifference <= 8 ? "matchingFill" : "flat"

  return "different"
}

function patchStatistics(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  stride: number,
  offset: number,
  width: number,
  height: number,
  box: 2 | 6,
) {
  if (width < box || height < box) return
  const count = (Math.floor((width - box) / 2) + 1) * (Math.floor((height - box) / 2) + 1)

  if (count < 4) return

  let varianceA = 0
  let varianceB = 0
  let covariance = 0
  let peakDifference = 0
  let meanDifference = 0

  for (let channel = 0; channel < 3; channel++) {
    let sumA = 0
    let sumB = 0

    for (let y = 0; y + box <= height; y += 2) {
      for (let x = 0; x + box <= width; x += 2) {
        const i = (offset + y * stride + x) * 4 + channel
        const first = areaMean(a, i, stride * 4, box)
        const second = areaMean(b, i, stride * 4, box)
        peakDifference = Math.max(peakDifference, Math.abs(first - second))
        sumA += first
        sumB += second
        varianceA += first * first
        varianceB += second * second
        covariance += first * second
      }
    }

    // Per-channel centering accommodates small color-conversion offsets
    // while retaining an absolute color check on both the control and its center.
    meanDifference = Math.max(meanDifference, Math.abs(sumA - sumB) / count)
    varianceA -= (sumA * sumA) / count
    varianceB -= (sumB * sumB) / count
    covariance -= (sumA * sumB) / count
  }

  return {
    meanDifference,
    peakDifference,
    minVariance: Math.min(varianceA, varianceB) / (3 * count),
    maxVariance: Math.max(varianceA, varianceB) / (3 * count),
    // The contrast/structure term of SSIM compares the centered patterns.
    aligned: 2 * covariance >= 0.95 * (varianceA + varianceB),
  }
}

function areaMean(data: Uint8ClampedArray, start: number, row: number, box: 2 | 6) {
  if (box === 2) return (data[start] + data[start + 4] + data[start + row] + data[start + row + 4]) / 4

  let sum = 0

  for (let y = 0; y < box; y++) {
    const first = start + y * row

    for (let x = 0; x < box; x++) sum += data[first + x * 4]
  }

  return sum / (box * box)
}

function alignedLandmarks(source: Uint8ClampedArray, side: number, difference: (i: number, j: number) => number) {
  const offsets = [-side, -1, 0, 1, side]
  const inset = Math.ceil(side * 0.08)
  let minX = side
  let maxX = 0
  let minY = side
  let maxY = 0

  // Sample app content away from the system bars. Two separated, textured
  // patches must agree in the upright image and distinguish a half turn.
  for (let y = inset; y < side - inset; y += 2) {
    for (let x = inset; x < side - inset; x += 2) {
      const i = y * side + x

      const edge = offsets.some((offset) => {
        const j = (i + offset) * 4
        const k = i * 4

        return (
          Math.abs(source[j] - source[k]) +
            Math.abs(source[j + 1] - source[k + 1]) +
            Math.abs(source[j + 2] - source[k + 2]) >
          72
        )
      })

      if (!edge || offsets.some((offset) => difference(i + offset, i + offset) > 8)) continue
      const reverse = offsets.reduce((sum, offset) => sum + difference(i + offset, side * side - 1 - i - offset), 0)

      if (reverse < 20 * offsets.length) continue
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)

      if (maxX - minX >= side / 3 || maxY - minY >= side / 3) return true
    }
  }

  return false
}
