// Decode only the small, noninterlaced 8-bit RGB/RGBA PNG created by Bun.Image below.
// The grid is for rejecting unconfirmed orientations, never for deriving input coordinates.
import { inflateSync } from "node:zlib"

const side = 24

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const da = Math.abs(p - a),
    db = Math.abs(p - b),
    dc = Math.abs(p - c)
  if (da <= db && da <= dc) return a
  return db <= dc ? b : c
}

async function thumbnail(jpeg: Buffer, side: number) {
  const png = await new Bun.Image(jpeg).resize(side, side).png({ compressionLevel: 0, palette: false }).buffer()
  const channels = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0
  if (!channels || png[24] !== 8 || png[28] !== 0 || png.readUInt32BE(16) !== side || png.readUInt32BE(20) !== side)
    throw new Error("Unsupported thumbnail format")
  const parts = []
  for (let i = 8; i + 12 <= png.length; ) {
    const size = png.readUInt32BE(i)
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") parts.push(png.subarray(i + 8, i + 8 + size))
    i += 12 + size
  }
  const stride = side * channels
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: side * (stride + 1) })
  const pixels = Buffer.alloc(stride * side)
  const rgb = Buffer.alloc(side * side * 3)
  for (let y = 0; y < side; y++) {
    const filter = raw[y * (stride + 1)]
    if (filter > 4) throw new Error("Invalid thumbnail filter")
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x
      const a = x >= channels ? pixels[i - channels] : 0
      const b = y ? pixels[i - stride] : 0
      const c = y && x >= channels ? pixels[i - stride - channels] : 0
      const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]
      pixels[i] = raw[y * (stride + 1) + 1 + x] + predictor
      if (x % channels < 3) rgb[3 * Math.floor(i / channels) + (x % channels)] = pixels[i]
    }
  }
  return rgb
}

const detailSide = 96

function background(rgb: Buffer) {
  const color = [0, 1, 2].map((channel) => {
    const samples = rgb.filter((_, i) => i % 3 === channel).sort()
    return samples[samples.length >> 1]
  })
  let near = 0
  for (let i = 0; i < rgb.length; i += 3) if (color.every((v, c) => Math.abs(v - rgb[i + c]) <= 12)) near++
  if (near >= (0.88 * rgb.length) / 3) return color
}

export async function videoGrid(jpeg: Buffer) {
  const { width, height } = await new Bun.Image(jpeg).metadata()
  if (width <= 0 || height <= 0 || width * height > 16_000_000) throw new Error("Invalid simulator image dimensions")
  const rgb = await thumbnail(jpeg, side)
  const color = background(rgb)
  const detail = color ? await thumbnail(jpeg, detailSide) : undefined
  return { width, height, rgb, ...(color && detail && { sparse: { color, detail } }) }
}

export type VideoGrid = Awaited<ReturnType<typeof videoGrid>>

type Sparse = NonNullable<VideoGrid["sparse"]>

// Compare the ink in a region, counting differences on both images' foreground.
// Uniform background cannot dilute an error, and missing or newly appearing marks
// contribute even when they have no matching pixels in the other image.
function landmark(a: Sparse, b: Sparse, x0: number, x1: number, y0: number, y1: number, gain = 1) {
  const n = detailSide
  const loss = [0, 0, 0, 0]
  const mass = [0, 0, 0, 0]
  let hits = 0,
    coherent = 0,
    weight = 0,
    sumX = 0,
    sumY = 0
  const ink = (v: number) => Math.sign(v) * Math.max(0, Math.abs(v) - 12)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * n + x) * 3
      const offsets = [i, ((n - 1 - x) * n + y) * 3, ((n - 1 - y) * n + n - 1 - x) * 3, (x * n + n - 1 - y) * 3]
      let peak = 0
      for (let c = 0; c < 3; c++) {
        const v = ink(a.detail[i + c] - a.color[c])
        peak = Math.max(peak, Math.abs(v))
        for (let r = 0; r < 4; r++) {
          const w = ink((b.detail[offsets[r] + c] - b.color[c]) / gain)
          loss[r] += Math.abs(v - w)
          mass[r] += Math.abs(v) + Math.abs(w)
        }
      }
      if (peak >= 8) {
        hits++
        weight += peak
        sumX += peak * x
        sumY += peak * y
        // Isolated compression speckles cannot establish a landmark.
        if (
          x + 1 < x1 &&
          y + 1 < y1 &&
          [i + 3, i + n * 3].every((j) => a.color.some((v, c) => Math.abs(a.detail[j + c] - v) >= 20))
        )
          coherent++
      }
    }
  }
  if (hits < 16 || weight < 400 || mass[0] < 1000) return
  const scores = loss.map((v, i) => (mass[i] ? v / mass[i] : 1))
  if (scores[0] > 0.28 || Math.min(...scores.slice(1)) < scores[0] + 0.35) return
  return { x: sumX / weight, y: sumY / weight, coherent }
}

// Bound disagreement across the entire screen, including every perimeter cell.
// Count a clearly changed cell at most once: the contrast of a black hardware
// cutout on a light background should not outweigh its actual footprint.
function sameSparseScene(a: Sparse, b: Sparse) {
  const columns = new Float32Array(detailSide)
  let total = 0
  for (let y = 0; y < detailSide; y++) {
    let row = 0
    for (let x = 0; x < detailSide; x++) {
      const i = (y * detailSide + x) * 3
      const delta = Math.max(
        Math.abs(a.detail[i] - b.detail[i]),
        Math.abs(a.detail[i + 1] - b.detail[i + 1]),
        Math.abs(a.detail[i + 2] - b.detail[i + 2]),
      )
      const changed = Math.min(1, Math.max(0, (delta - 8) / 24))
      row += changed
      columns[x] += changed
      // Long narrow rails and banners can have little area but span a whole axis.
      if (columns[x] > detailSide / 2 || row > detailSide / 2) return false
    }
    total += row
    if (total > (detailSide * detailSide) / 40) return false
  }
  return true
}

// Fit one opacity for the whole app interior. The uncompensated frame must still
// contain a readable mark before applying that gain to any of the four rotations.
function fadedBody(a: Sparse, b: Sparse) {
  let energy = 0,
    dot = 0,
    visible = 0,
    peak = 0
  for (let y = 8; y < 88; y++) {
    for (let x = 8; x < 88; x++) {
      let contrast = 0
      for (let c = 0; c < 3; c++) {
        const i = (y * detailSide + x) * 3 + c
        const v = a.detail[i] - a.color[c],
          w = b.detail[i] - b.color[c]
        energy += v * v
        dot += v * w
        contrast = Math.max(contrast, Math.abs(w))
      }
      if (contrast >= 12) visible++
      peak = Math.max(peak, contrast)
    }
  }
  const gain = dot / energy
  if (visible >= 16 && peak >= 28 && gain >= 0.2 && gain < 0.9) return landmark(a, b, 8, 88, 8, 88, gain)
}

function sparseUpright(a: Sparse, b: Sparse) {
  // Use the entire interior for the first comparison: matching a status bar
  // or a single surviving patch cannot hide a replaced scene.
  const body = landmark(a, b, 8, 88, 8, 88) ?? fadedBody(a, b)
  if (!body || body.coherent < 3) return false
  // A second, distant mark must independently prefer upright over every rotation.
  // Skip rounded corners, which the native encoder and simctl mask differently.
  for (const [x0, x1, y0, y1] of [
    [24, 72, 0, 8],
    [24, 72, 88, 96],
    [0, 8, 24, 72],
    [88, 96, 24, 72],
  ]) {
    const edge = landmark(a, b, x0, x1, y0, y1)
    if (edge && Math.hypot(edge.x - body.x, edge.y - body.y) >= detailSide / 3) return true
  }
  return false
}

export function upright(reference: VideoGrid, frame: VideoGrid) {
  if (Math.abs(reference.width * 0.4 - frame.width) > 2 || Math.abs(reference.height * 0.4 - frame.height) > 2)
    return false
  const candidate = frame.sparse
  if (
    reference.sparse &&
    (!candidate ||
      reference.sparse.color.some((v, c) => Math.abs(v - candidate.color[c]) > 8) ||
      !sameSparseScene(reference.sparse, candidate))
  )
    return false
  const scores = [0, 0, 0, 0]
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const offsets = [
        y * side + x,
        (side - 1 - x) * side + y,
        (side - 1 - y) * side + side - 1 - x,
        x * side + side - 1 - y,
      ]
      for (let k = 0; k < 4; k++)
        for (let c = 0; c < 3; c++)
          scores[k] += Math.abs(reference.rgb[3 * offsets[0] + c] - frame.rgb[3 * offsets[k] + c])
    }
  }
  // A new scene, symmetric image or transition has insufficient evidence. Prefer the official still.
  const count = reference.rgb.length
  const alternative = Math.min(...scores.slice(1))
  if (scores[0] < 24 * count && scores[0] + 3 * count < alternative && scores[0] * 2 < alternative) return true
  return !!(reference.sparse && frame.sparse && sparseUpright(reference.sparse, frame.sparse))
}
