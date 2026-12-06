type Image = HTMLImageElement | ImageBitmap

type Size = { width: number; height: number }

type Rect = Size & { x: number; y: number }

type Pixels = Pick<ImageData, "width" | "height" | "data">

type Sample = { x: number; y: number; r: number; g: number; b: number }

// Search farther than we accept: fast motion can otherwise make the neighboring table row look like the best match.
const travel = 36

const guard = 72

const capacity = (2 * guard + 1) ** 2

const maxError = 12

const margin = 5

/** Sparse samples of the measured patch. Each cell contributes its strongest edge, so whitespace cannot dominate. */
export function visualSamples(pixels: Pixels) {
  const { width, height, data } = pixels
  const samples: Sample[] = []
  const stepX = Math.max(3, Math.ceil(width / 12))
  const stepY = Math.max(3, Math.ceil(height / 8))

  for (let y = 0; y < height - 1; y += stepY) {
    for (let x = 0; x < width - 1; x += stepX) {
      let best = 23
      let offset = -1

      for (let j = y; j < Math.min(height - 1, y + stepY); j++) {
        for (let i = x; i < Math.min(width - 1, x + stepX); i++) {
          const k = (width * j + i) * 4
          let edge = 0

          for (let c = k; c < k + 3; c++)
            edge += Math.abs(data[c]! - data[c + 4]!) + Math.abs(data[c]! - data[c + width * 4]!)

          if (edge > best) {
            best = edge
            offset = k
          }
        }
      }

      if (offset >= 0)
        samples.push({
          x: (offset / 4) % width,
          y: Math.floor(offset / 4 / width),
          r: data[offset]!,
          g: data[offset + 1]!,
          b: data[offset + 2]!,
        })
    }
  }

  return samples.length >= 8 ? samples : undefined
}

/** Returns a visual offset inside the search image only when competing locations score distinctly worse. */
export function locateVisualPatch(
  pixels: Pixels,
  size: Size,
  samples: readonly Sample[],
  previous: { x: number; y: number },
  scores = new Uint16Array(capacity),
) {
  const { width, height, data } = pixels
  const cols = width - size.width + 1
  const rows = height - size.height + 1

  if (!samples.length || cols < 1 || rows < 1 || cols * rows > scores.length) return
  const offsets = samples.map((s) => 4 * (s.y * width + s.x))
  const threshold = maxError * samples.length
  const gap = margin * samples.length
  let best = threshold + 1
  let bestX = -1
  let bestY = -1

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const start = (y * width + x) * 4
      let score = 0

      for (let i = 0; i < samples.length; i++) {
        const k = start + offsets[i]!
        const s = samples[i]!
        score += Math.max(Math.abs(data[k]! - s.r), Math.abs(data[k + 1]! - s.g), Math.abs(data[k + 2]! - s.b))

        if (score >= best + gap) break
      }

      scores[y * cols + x] = score

      if (best === 0 && score === 0 && (Math.abs(x - bestX) > 1 || Math.abs(y - bestY) > 1)) return

      if (score < best) {
        best = score
        bestX = x
        bestY = y
      }
    }
  }

  if (best > threshold || Math.abs(bestX - previous.x) > travel || Math.abs(bestY - previous.y) > travel) return

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (scores[y * cols + x]! < best + gap && (Math.abs(x - bestX) > 1 || Math.abs(y - bestY) > 1)) return
    }
  }

  return { x: bestX, y: bestY }
}

function imageSize(image: Image) {
  return "naturalWidth" in image
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height }
}

/** One advisory outline. Only seed from a measured rectangle on its own displayed image. A lost track needs a new seed. */
export function createVisualTracker() {
  let scores: Uint16Array<ArrayBuffer> | undefined
  let context: CanvasRenderingContext2D | null | undefined
  let stationary: { image: Size; screen: Size; region: Rect; pixels: Pixels } | undefined

  let state:
    | {
        image: Size
        screen: Size
        rect: Rect
        scale: number
        origin: Rect
        x: number
        y: number
        samples: Sample[]
      }
    | undefined

  function read(image: Image, scale: number, x: number, y: number, width: number, height: number) {
    try {
      context ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true })

      if (!context) return
      const canvas = context.canvas

      if (canvas.width !== width) canvas.width = width

      if (canvas.height !== height) canvas.height = height
      context.globalCompositeOperation = "copy"
      context.drawImage(image, x / scale, y / scale, width / scale, height / scale, 0, 0, width, height)

      return context.getImageData(0, 0, width, height)
    } catch {
      // The frame may be revoked or unreadable. Never carry the old outline into that frame.
      return
    }
  }

  return {
    reset() {
      stationary = undefined
      state = undefined
    },
    seed(image: Image, screen: Size, rect: Rect) {
      stationary = undefined
      state = undefined
      const dimensions = imageSize(image)

      if (
        ![screen.width, screen.height, rect.width, rect.height, dimensions.width, dimensions.height].every(
          (v) => Number.isFinite(v) && v > 0,
        )
      )
        return false

      if (
        Math.abs(dimensions.width * screen.height - dimensions.height * screen.width) >
        Math.max(screen.width, screen.height)
      )
        return false

      if (!(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= screen.width && rect.y + rect.height <= screen.height))
        return false
      const sx = dimensions.width / screen.width
      const sy = dimensions.height / screen.height
      const scale = Math.min(1, 144 / (rect.width * sx), 72 / (rect.height * sy))

      const origin = {
        x: Math.round(rect.x * sx * scale),
        y: Math.round(rect.y * sy * scale),
        width: Math.floor(rect.width * sx * scale),
        height: Math.floor(rect.height * sy * scale),
      }

      const pixels =
        origin.width >= 5 && origin.height >= 5 && read(image, scale, origin.x, origin.y, origin.width, origin.height)

      const samples = pixels && visualSamples(pixels)

      if (!samples) {
        // Compare every native pixel touching the original bounds, including fractional edge pixels.
        // A large, textureless root is too expensive to prove stationary; leave it unknown.
        const x = Math.floor(rect.x * sx)
        const y = Math.floor(rect.y * sy)
        const width = Math.min(dimensions.width, Math.ceil((rect.x + rect.width) * sx)) - x
        const height = Math.min(dimensions.height, Math.ceil((rect.y + rect.height) * sy)) - y

        if (width > 0 && height > 0 && width * height <= 256 * 256) {
          const baseline = read(image, 1, x, y, width, height)

          if (baseline)
            stationary = { image: dimensions, screen: { ...screen }, region: { x, y, width, height }, pixels: baseline }
        }

        return false
      }

      state = {
        image: dimensions,
        screen: { ...screen },
        rect: { ...rect },
        scale,
        origin,
        x: origin.x,
        y: origin.y,
        samples,
      }

      return true
    },
    unchanged(image: Image, screen: Size): boolean {
      const s = stationary
      stationary = undefined

      if (!s) return false
      const dimensions = imageSize(image)

      if (
        dimensions.width !== s.image.width ||
        dimensions.height !== s.image.height ||
        screen.width !== s.screen.width ||
        screen.height !== s.screen.height
      )
        return false
      const { x, y, width, height } = s.region
      const pixels = read(image, 1, x, y, width, height)

      if (!pixels) return false
      const baseline = s.pixels.data

      for (let i = 0; i < baseline.length; i++) {
        if (pixels.data[i] !== baseline[i]) return false
      }

      stationary = s

      return true
    },
    update(image: Image, screen: Size): Rect | undefined {
      const s = state
      state = undefined

      if (!s) return
      const dimensions = imageSize(image)

      if (
        dimensions.width !== s.image.width ||
        dimensions.height !== s.image.height ||
        screen.width !== s.screen.width ||
        screen.height !== s.screen.height
      )
        return
      const x = Math.max(0, s.x - guard)
      const y = Math.max(0, s.y - guard)
      const w = Math.min(Math.floor(dimensions.width * s.scale), s.x + s.origin.width + guard) - x
      const h = Math.min(Math.floor(dimensions.height * s.scale), s.y + s.origin.height + guard) - y
      const pixels = read(image, s.scale, x, y, w, h)

      const hit =
        pixels &&
        locateVisualPatch(
          pixels,
          s.origin,
          s.samples,
          { x: s.x - x, y: s.y - y },
          (scores ??= new Uint16Array(capacity)),
        )

      if (!hit) return
      const left = x + hit.x
      const top = y + hit.y

      const rect = {
        ...s.rect,
        x: s.rect.x + ((left - s.origin.x) * screen.width) / (dimensions.width * s.scale),
        y: s.rect.y + ((top - s.origin.y) * screen.height) / (dimensions.height * s.scale),
      }

      if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > screen.width || rect.y + rect.height > screen.height) return
      state = { ...s, x: left, y: top }

      return rect
    },
  }
}
