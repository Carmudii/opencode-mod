type Frame = { x: number; y: number; width: number; height: number }
type Point = { x: number; y: number }
type Placement = { a: Point; b: Point }
type Edge = { firstItem?: string; secondItem?: string; firstAttribute: string; secondAttribute: string }
type Item = {
  instanceId?: string
  frame: Frame
  properties?: Readonly<Record<string, string | number | boolean | null>>
  relatedFrames?: Readonly<Record<string, Frame>>
  relatedDirections?: Readonly<Record<string, string>>
}

function anchor(rect: Frame, attr: string, direction?: string): Point | undefined {
  const midX = rect.x + rect.width / 2,
    midY = rect.y + rect.height / 2
  switch (attr) {
    case "left":
      return { x: rect.x, y: midY }
    case "right":
      return { x: rect.x + rect.width, y: midY }
    case "top":
      return { x: midX, y: rect.y }
    case "bottom":
      return { x: midX, y: rect.y + rect.height }
    case "centerX":
    case "centerY":
      return { x: midX, y: midY }
    case "leading":
    case "trailing":
      if (direction !== "rtl" && direction !== "ltr") return
      return { x: (attr === "leading") === (direction === "ltr") ? rect.x : rect.x + rect.width, y: midY }
    default:
      return
  }
}

function dimension(rect: Frame, attr: string): Placement | undefined {
  if (attr === "width")
    return { a: { x: rect.x, y: rect.y + rect.height / 2 }, b: { x: rect.x + rect.width, y: rect.y + rect.height / 2 } }
  if (attr === "height")
    return { a: { x: rect.x + rect.width / 2, y: rect.y }, b: { x: rect.x + rect.width / 2, y: rect.y + rect.height } }
}

/** View positions are screen points. Margin/baseline anchors require separate, observed geometry. */
export function connection(match: Item, edge: Edge): Placement[] {
  const frame = (id: string | undefined) => id && (id === match.instanceId ? match.frame : match.relatedFrames?.[id])
  const direction = (id: string | undefined) =>
    id === match.instanceId
      ? String(match.properties?.layoutDirection ?? "")
      : id
        ? match.relatedDirections?.[id]
        : undefined
  const first = frame(edge.firstItem)
  if (!first) return []
  const span = dimension(first, edge.firstAttribute)
  if (!edge.secondItem) return span ? [span] : []
  const second = frame(edge.secondItem)
  if (!second) return []
  if (span) {
    const other = dimension(second, edge.secondAttribute)
    return other ? [span, other] : []
  }
  const a = anchor(first, edge.firstAttribute, direction(edge.firstItem))
  const b = anchor(second, edge.secondAttribute, direction(edge.secondItem))
  return a && b ? [{ a, b }] : []
}
