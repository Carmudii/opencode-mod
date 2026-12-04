import { corners, type ViewDebuggerRow } from "./view-debugger-model"

export type ScreenRect = { x: number; y: number; width: number; height: number }

type Edge = { x: number; rank: number; start: boolean }

type Strip = { y: number; enter: boolean; left: Edge; right: Edge }

type Bounds = { x1: number; y1: number; x2: number; y2: number }

const screenContainer =
  /^(?:XCUIElementType|AX)?(?:Application|Window|Other|Group|LayoutArea|LayoutItem|ScrollView|CollectionView|Table|Toolbar)$/

const encloses = (a: Bounds, b: Bounds) => a.x1 <= b.x1 && a.y1 <= b.y1 && a.x2 >= b.x2 && a.y2 >= b.y2

/** Parts of outer outside its contained foreground rectangle. */
function outside(outer: Bounds, inner?: Bounds) {
  const { x1, y1, x2, y2 } = outer

  if (!inner) return [{ x: x1, y: y1, width: x2 - x1, height: y2 - y1 }]
  const pieces: ScreenRect[] = []

  if (inner.y1 > y1) pieces.push({ x: x1, y: y1, width: x2 - x1, height: inner.y1 - y1 })

  if (inner.y2 < y2) pieces.push({ x: x1, y: inner.y2, width: x2 - x1, height: y2 - inner.y2 })

  if (inner.x1 > x1) pieces.push({ x: x1, y: inner.y1, width: inner.x1 - x1, height: inner.y2 - inner.y1 })

  if (inner.x2 < x2) pieces.push({ x: inner.x2, y: inner.y1, width: x2 - inner.x2, height: inner.y2 - inner.y1 })

  return pieces
}

/** Assign the original screenshot once, using all captured rows in back-to-front order.
 * Apply scene filters to these pieces after assignment so removing a plane cannot reveal its pixels behind it. */
export function screenRegions(rows: readonly ViewDebuggerRow[], width: number, height: number) {
  // Layout wrappers describe hit bounds; their traversal order does not establish
  // that they paint over controls. Give them only the residual screenshot pixels.
  // Keep paint order between concrete faces, including sheets and picker wheels.
  const wrappers: ViewDebuggerRow[] = []
  const faces: ViewDebuggerRow[] = []

  for (const row of rows) {
    if (screenContainer.test(row.accessibilityRole ?? "") && !/Toolbar$/.test(row.accessibilityRole ?? ""))
      wrappers.push(row)
    else faces.push(row)
  }

  const result = partition([...wrappers, ...faces], width, height)
  const siblings = new Map<string, number>()

  // A screenshot cannot distinguish coincident accessibility siblings. Keep their
  // shared visible pixels on the reference, regardless of AX enumeration order.
  for (const row of rows) {
    if (row.hidden || !row.accessibilityRole || row.parent === undefined || !row.frame) continue
    const { x, y, width, height } = row.frame
    const key = [row.parent, x, y, width, height].join("/")
    const previous = siblings.get(key)

    if (previous !== undefined) {
      for (const index of [previous, row.index]) {
        const pieces = result.byRow.get(index)

        if (!pieces) continue

        for (const piece of pieces) result.base.push(piece)
        result.byRow.delete(index)
      }
    }

    siblings.set(key, row.index)
  }

  return result
}

function partition(rows: readonly ViewDebuggerRow[], width: number, height: number) {
  const byRow = new Map<number, ScreenRect[]>()
  const base: ScreenRect[] = []

  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { byRow, base }

  const boxes: (Bounds & { rank: number })[] = []
  let nested = true

  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]

    if (row.hidden || row.visibleFrame === null) continue
    const quad = row.visibleFrame ? corners({ ...row, frame: row.visibleFrame }) : corners(row)

    if (!quad || !quad.every((p, index) => p.x === quad[(index + 1) % 4].x || p.y === quad[(index + 1) % 4].y)) continue
    const xs = quad.map((p) => p.x)
    const ys = quad.map((p) => p.y)
    const x1 = Math.max(0, Math.min(...xs))
    const x2 = Math.min(width, Math.max(...xs))
    const y1 = Math.max(0, Math.min(...ys))
    const y2 = Math.min(height, Math.max(...ys))

    if (x1 >= x2 || y1 >= y2) continue

    // An AX window or layout wrapper can span the display while only its picker or sheet draws.
    // Leave the unclaimed background on the reference plane and keep the wrapper as a wireframe.
    if (x1 === 0 && y1 === 0 && x2 === width && y2 === height && screenContainer.test(row.accessibilityRole ?? "")) {
      continue
    }

    const box = { x1, y1, x2, y2, rank: i + 1 }
    const front = boxes.at(-1)

    if (front && encloses(front, box)) continue

    if (front && !encloses(box, front)) nested = false
    boxes.push(box)

    if (x1 === 0 && y1 === 0 && x2 === width && y2 === height) break
  }

  if (nested) {
    // In a containment chain the next foreground box already covers every nearer descendant.
    let front: Bounds | undefined

    for (const box of boxes) {
      byRow.set(rows[box.rank - 1].index, outside(box, front))
      front = box
    }

    return { byRow, base: outside({ x1: 0, y1: 0, x2: width, y2: height }, front) }
  }

  const events: Strip[] = []

  for (const { x1, y1, x2, y2, rank } of boxes) {
    const left: Edge = { x: x1, rank, start: true }
    const right: Edge = { x: x2, rank, start: false }
    events.push({ y: y1, enter: true, left, right }, { y: y2, enter: false, left, right })
  }

  // A leaf holds its paint rank while the horizontal sweep is inside its rectangle.
  // The root is the frontmost active rank, or zero for the unclaimed screenshot.
  const leaves = 2 ** Math.ceil(Math.log2(Math.max(1, rows.length)))
  const ranks = new Uint32Array(2 * leaves)

  function cross(edge: Edge) {
    let node = leaves + edge.rank - 1
    ranks[node] = edge.start ? edge.rank : 0

    while (node > 1) {
      node = Math.floor(node / 2)
      const winner = Math.max(ranks[node * 2], ranks[node * 2 + 1])

      if (ranks[node] === winner) break
      ranks[node] = winner
    }
  }

  const active = new Set<Edge>()
  let previous = new Map<number, { rank: number; rect: ScreenRect }>()

  function strip(top: number, bottom: number) {
    const next = new Map<number, { rank: number; rect: ScreenRect }>()
    let rank = 0
    let left = 0

    function emit(right: number) {
      if (right === left) return
      const span = right - left
      const above = previous.get(left)

      if (above && above.rank === rank && above.rect.width === span) {
        above.rect.height = bottom - above.rect.y
        next.set(left, above)
      } else {
        const rect = { x: left, y: top, width: span, height: bottom - top }
        next.set(left, { rank, rect })

        if (!rank) base.push(rect)
        else {
          const index = rows[rank - 1].index
          const pieces = byRow.get(index)

          if (pieces) pieces.push(rect)
          else byRow.set(index, [rect])
        }
      }

      left = right
    }

    const edges = Array.from(active).sort((a, b) => a.x - b.x)

    for (let i = 0; i < edges.length; ) {
      const x = edges[i].x

      do {
        cross(edges[i++])
      } while (i < edges.length && edges[i].x === x)

      if (ranks[1] !== rank) {
        emit(x)
        rank = ranks[1]
      }
    }

    emit(width)
    previous = next
  }

  let top = 0

  for (const event of events.sort((a, b) => a.y - b.y)) {
    if (event.y > top) strip(top, event.y)
    top = event.y

    if (event.enter) {
      active.add(event.left)
      active.add(event.right)
    } else {
      active.delete(event.left)
      active.delete(event.right)
    }
  }

  if (top < height) strip(top, height)

  return { byRow, base }
}
