export type Point = { x: number; y: number }

export type ViewDebuggerRow = {
  index: number
  parent?: number
  depth?: number
  label: string
  accessibilityRole?: string
  frame?: { x: number; y: number; width: number; height: number }
  visibleFrame?: { x: number; y: number; width: number; height: number } | null
  quad?: readonly Point[]
  contentsReason?: string
  image?: string
  hidden?: boolean
  zPosition?: number
}

export type Camera = { yaw: number; pitch: number; zoom: number; pan: Point; spacing: number }

export function initialCamera(): Camera {
  return { yaw: 0, pitch: 0, zoom: 1, pan: { x: 0, y: 0 }, spacing: 16 }
}

const cross = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)

function convex(points: readonly Point[]) {
  if (points.length !== 4 || !points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) return false
  const turns = points.map((p, i) => cross(p, points[(i + 1) % 4], points[(i + 2) % 4]))

  return turns.every((n) => n > 1e-7) || turns.every((n) => n < -1e-7)
}

export function corners(row: ViewDebuggerRow) {
  if (row.quad) return convex(row.quad) ? row.quad : undefined

  if (!row.frame) return
  const { x, y, width, height } = row.frame

  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return

  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ]
}

/** Parallel projection keeps all layer planes parallel, so paint order also defines pick order. */
export function projector(width: number, height: number, viewport: Point, camera: Camera, depth: number) {
  const yaw = (camera.yaw * Math.PI) / 180,
    pitch = (camera.pitch * Math.PI) / 180

  const cy = Math.cos(yaw),
    sy = Math.sin(yaw),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch)

  const span = depth * camera.spacing

  const scale =
    camera.zoom *
    Math.min(
      (viewport.x * 0.88) / Math.max(1, width * cy + Math.abs(span * sy)),
      (viewport.y * 0.88) / Math.max(1, height * cp + Math.abs(width * sy * sp) + Math.abs(span * cy * sp)),
    )

  return (point: Point, z: number): Point => {
    const x = point.x - width / 2,
      y = point.y - height / 2

    const layer = z - span / 2

    return {
      x: viewport.x / 2 + camera.pan.x + scale * (x * cy + layer * sy),
      y: viewport.y / 2 + camera.pan.y + scale * (y * cp + x * sy * sp - layer * cy * sp),
    }
  }
}

/** Invert the parallel projection on the grabbed layer's constant-depth plane. */
export function unproject(project: (p: Point, z: number) => Point, cursor: Point, z: number): Point | undefined {
  const origin = project({ x: 0, y: 0 }, z)
  const right = project({ x: 1, y: 0 }, z)
  const down = project({ x: 0, y: 1 }, z)

  const xx = right.x - origin.x,
    xy = right.y - origin.y

  const yx = down.x - origin.x,
    yy = down.y - origin.y

  const det = xx * yy - xy * yx

  if (Math.abs(det) < 1e-12) return

  const dx = cursor.x - origin.x,
    dy = cursor.y - origin.y

  return { x: (dx * yy - dy * yx) / det, y: (dy * xx - dx * xy) / det }
}

export function zoomAt(camera: Camera, viewport: Point, factor: number, anchor: Point, target = anchor): Camera {
  const zoom = Math.max(0.25, Math.min(8, camera.zoom * factor))
  const ratio = zoom / camera.zoom

  return {
    ...camera,
    zoom,
    pan: {
      x: target.x - viewport.x / 2 - (anchor.x - viewport.x / 2 - camera.pan.x) * ratio,
      y: target.y - viewport.y / 2 - (anchor.y - viewport.y / 2 - camera.pan.y) * ratio,
    },
  }
}

export function contains(quad: readonly Point[], point: Point) {
  if (quad.length !== 4 || Math.abs(cross(quad[0], quad[1], quad[2])) < 1e-10) return false
  const edges = quad.map((p, i) => cross(p, quad[(i + 1) % 4], point))

  return edges.every((n) => n >= 0) || edges.every((n) => n <= 0)
}

export function pickPlane<T extends { quad: readonly Point[] }>(planes: readonly T[], point: Point, behind?: T) {
  const start = behind ? planes.indexOf(behind) : planes.length

  for (let n = 1; n <= planes.length; n++) {
    const plane = planes[(start - n + planes.length) % planes.length]

    if (contains(plane.quad, point)) return plane
  }
}

/** CSS homography from a width × height image to four ordered screen-space corners. */
export function textureMatrix(q: readonly Point[], width: number, height: number) {
  const [a, b, c, d] = q

  const dx = b.x - c.x,
    dy = b.y - c.y,
    ex = d.x - c.x,
    ey = d.y - c.y

  const ux = a.x - b.x + c.x - d.x,
    uy = a.y - b.y + c.y - d.y

  const det = dx * ey - ex * dy

  if (Math.abs(det) < 1e-10) return

  const g = (ux * ey - ex * uy) / det,
    h = (dx * uy - ux * dy) / det

  return [
    (b.x - a.x + g * b.x) / width,
    (b.y - a.y + g * b.y) / width,
    0,
    g / width,
    (d.x - a.x + h * d.x) / height,
    (d.y - a.y + h * d.y) / height,
    0,
    h / height,
    0,
    0,
    1,
    0,
    a.x,
    a.y,
    0,
    1,
  ]
}

export function descendants(rows: readonly ViewDebuggerRow[], root: number) {
  const children = new Map<number, number[]>()

  for (const row of rows) {
    if (row.parent === undefined) continue
    const siblings = children.get(row.parent)

    if (siblings) siblings.push(row.index)
    else children.set(row.parent, [row.index])
  }

  const found = new Set<number>()
  const pending = [root]

  while (pending.length) {
    const index = pending.pop()!

    if (found.has(index)) continue
    found.add(index)

    for (const child of children.get(index) ?? []) pending.push(child)
  }

  return found
}

export function screenImage(src?: string) {
  return src && /^data:image\/(?:png|jpeg);base64,/.test(src) ? src : undefined
}

export function localImage(src?: string) {
  return src && src.length <= 12 * 1024 * 1024 ? screenImage(src) : undefined
}

/** Layout-only tiers. Never use them as native hierarchy depths or review evidence. */
export function stackLayers<T extends { row: ViewDebuggerRow; quad: readonly Point[]; depth: number }>(
  layers: readonly T[],
) {
  const result: (T & { tier: number })[] = []
  const boxes: { left: number; right: number; top: number; bottom: number }[] = []
  const byIndex = new Map<number, number>()
  let highest = 0

  for (const layer of layers) {
    const x = layer.quad.map((p) => p.x),
      y = layer.quad.map((p) => p.y)

    const box = { left: Math.min(...x), right: Math.max(...x), top: Math.min(...y), bottom: Math.max(...y) }
    let tier = 0

    if (layer.row.depth !== undefined) {
      const parent = layer.row.parent === undefined ? undefined : byIndex.get(layer.row.parent)
      tier = Math.max(layer.depth, parent === undefined ? 0 : parent + 1)

      for (let i = result.length - 1; i >= 0 && tier <= highest; i--) {
        const below = result[i],
          other = boxes[i]

        if (
          below.tier < tier ||
          box.left >= other.right ||
          box.right <= other.left ||
          box.top >= other.bottom ||
          box.bottom <= other.top
        )
          continue
        // A separating edge on either convex quad means the bounds intersect but the layers do not.

        if (separated(layer.quad, below.quad) || separated(below.quad, layer.quad)) continue
        tier = below.tier + 1
      }
    }

    highest = Math.max(highest, tier)
    boxes.push(box)
    byIndex.set(layer.row.index, tier)
    result.push({ ...layer, tier })
  }

  return result
}

function separated(a: readonly Point[], b: readonly Point[]) {
  const sign = Math.sign(cross(a[0], a[1], a[2]))

  return a.some((p, i) => b.every((q) => sign * cross(p, a[(i + 1) % 4], q) <= 0))
}

export function paintOrder<T extends { tier: number }>(layers: readonly T[], spacing: number): readonly T[] {
  return spacing === 0 ? layers : layers.toSorted((a, b) => a.tier - b.tier)
}

/** Keep textures and selection individually addressable. Contiguous wireframe runs
 * share one SVG, so every projected row participates without one DOM node per row. */
export function drawingGroups<T extends { row: ViewDebuggerRow }>(
  layers: readonly T[],
  images: ReadonlyMap<number, string>,
  selected?: number,
) {
  const groups: (T | { start: number; end: number })[] = []

  for (const [i, { row }] of layers.entries()) {
    if (layers.length <= 600 || row.index === selected || images.has(row.index)) groups.push(layers[i])
    else {
      const last = groups.at(-1)

      if (last && "end" in last) last.end = i + 1
      else groups.push({ start: i, end: i + 1 })
    }
  }

  return groups
}
