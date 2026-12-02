import type { SceneCapture } from "./debugger-scene"
import type { Component } from "./review-evidence"

type Frame = Pick<Component, "x" | "y" | "width" | "height">

type Axis = "x" | "y"

type Side = "left" | "right" | "top" | "bottom"

export type Target = { index: number; element: Component; clip?: string }

export type Ruler = {
  axis: Axis
  from: number
  to: number
  at: number
  kind: "gap" | "inset" | "offset"
  side: Side
  name: string
}

type Band = Frame & { axis: Axis; value: number; kind: "inset" | "gap"; side: Side }

const axes = ["x", "y"] as const

const other = (axis: Axis) => (axis === "x" ? "y" : "x")

const end = (f: Frame, axis: Axis) => f[axis] + (axis === "x" ? f.width : f.height)

const side = (axis: Axis, after: boolean): Side =>
  axis === "x" ? (after ? "right" : "left") : after ? "bottom" : "top"

const name = (el: Component) => el.label || el.identifier || el.role

const parent = (path?: readonly number[]) => (path?.length ? path.slice(0, -1).join("/") : undefined)

const contains = (a: Frame, b: Frame) =>
  b.x >= a.x && b.y >= a.y && end(b, "x") <= end(a, "x") && end(b, "y") <= end(a, "y")

function hidden(element: Component) {
  const a = element.attributes

  return a?.hidden === "true" || a?.isHidden === "true" || a?.visible === "false" || a?.displayed === "false"
}

type Branch = { hidden?: boolean; children?: Map<number, Branch> }

function hiddenBranches(elements: readonly Component[]) {
  const root: Branch = {}

  for (const element of elements) {
    if (!element.path || !hidden(element)) continue
    let branch = root

    for (const index of element.path) {
      if (branch.hidden) break
      const children = (branch.children ??= new Map())
      let next = children.get(index)

      if (!next) {
        next = {}
        children.set(index, next)
      }

      branch = next
    }

    branch.hidden = true
  }

  return root
}

function hiddenAt(root: Branch, path: readonly number[] | undefined) {
  let branch: Branch | undefined = root

  for (const index of path ?? []) {
    if (branch.hidden) return true
    branch = branch.children?.get(index)

    if (!branch) return false
  }

  return !!branch.hidden
}

export function measurementIndex(capture: SceneCapture, targets: readonly Target[]) {
  const screen = { x: 0, y: 0, width: capture.shot.width, height: capture.shot.height }
  const branches = hiddenBranches(capture.shot.elements)
  const byIndex = new Map<number, Target>()
  const byPath = new Map<string, Target | undefined>()
  const siblings = new Map<string, Target[]>()
  const incomplete = new Set<string>()

  // An unprojected UIView can still be in the navigator. It supplies no edge for a container measurement.
  for (const layer of capture.native?.layers ?? []) {
    const key = parent(layer.path)

    if (key !== undefined && !layer.quad && !layer.hidden && !layer.effectivelyHidden && layer.alpha > 0)
      incomplete.add(key)
  }

  for (const item of targets) {
    const el = item.element

    if (hidden(el) || hiddenAt(branches, el.path)) continue
    byIndex.set(item.index, item)

    if (!el.path) continue
    const path = el.path.join("/")
    byPath.set(path, byPath.has(path) ? undefined : item)
    const key = parent(el.path)

    if (key === undefined) continue

    if (item.clip || !contains(screen, el)) incomplete.add(key)
    const group = siblings.get(key)

    if (group) group.push(item)
    else siblings.set(key, [item])
  }

  return { screen, byIndex, byPath, siblings, incomplete, truncated: capture.native?.scene.truncated === true }
}

type Index = ReturnType<typeof measurementIndex>

type Measurements = { target: Target; children: Frame[]; bands: Band[]; rulers: Ruler[] }

function strip(axis: Axis, from: number, to: number, low: number, high: number) {
  return axis === "x"
    ? { x: from, y: low, width: to - from, height: high - low }
    : { x: low, y: from, width: high - low, height: to - from }
}

// Merge the measured spans along one edge, keeping holes between columns or rows.
function spans(frames: Frame[], axis: Axis) {
  const result: { start: number; end: number }[] = []

  for (const frame of frames.sort((a, b) => a[axis] - b[axis])) {
    const last = result.at(-1)

    if (last && frame[axis] <= last.end) last.end = Math.max(last.end, end(frame, axis))
    else result.push({ start: frame[axis], end: end(frame, axis) })
  }

  return result
}

// A hatch must lie in an empty band between measured children with a shared perpendicular span.
function childGaps(frames: Frame[], axis: Axis): Band[] {
  const cross = other(axis)
  const groups: { start: number; end: number; near: Frame[]; far: Frame[] }[] = []

  for (const f of [...frames].sort((a, b) => a[axis] - b[axis] || end(b, axis) - end(a, axis))) {
    const last = groups.at(-1)

    if (!last || f[axis] > last.end) {
      groups.push({ start: f[axis], end: end(f, axis), near: [f], far: [f] })
      continue
    }

    if (f[axis] === last.start) last.near.push(f)
    const far = end(f, axis)

    if (far === last.end) last.far.push(f)

    if (far <= last.end) continue
    last.end = far
    last.far = [f]
  }

  const result: Band[] = []

  for (let i = 1; i < groups.length; i++) {
    const a = groups[i - 1],
      b = groups[i]

    const from = spans(a.far, cross),
      to = spans(b.near, cross)

    let left = 0,
      right = 0

    while (left < from.length && right < to.length) {
      const previous = from[left],
        next = to[right]

      const low = Math.max(previous.start, next.start),
        high = Math.min(previous.end, next.end)

      if (high > low)
        result.push({
          ...strip(axis, a.end, b.start, low, high),
          axis,
          value: b.start - a.end,
          kind: "gap",
          side: side(axis, true),
        })

      if (previous.end <= next.end) left++

      if (next.end <= previous.end) right++
    }
  }

  return result
}

function containerBands(container: Frame, children: Frame[]) {
  const bands: Band[] = []

  for (const axis of axes) {
    const cross = other(axis)
    const low = children.reduce((n, c) => Math.min(n, c[axis]), Infinity)
    const high = children.reduce((n, c) => Math.max(n, end(c, axis)), -Infinity)
    // Left/right bands cover the corners, top/bottom bands fit between them.
    const lo = axis === "x" ? container[cross] : children.reduce((n, c) => Math.min(n, c[cross]), Infinity)
    const hi = axis === "x" ? end(container, cross) : children.reduce((n, c) => Math.max(n, end(c, cross)), -Infinity)

    for (const after of [false, true]) {
      const from = after ? high : container[axis],
        to = after ? end(container, axis) : low

      if (to > from)
        bands.push({ ...strip(axis, from, to, lo, hi), axis, value: to - from, kind: "inset", side: side(axis, after) })
    }

    bands.push(...childGaps(children, axis))
  }

  return bands
}

function nearest(frame: Frame, peers: Target[], ancestor: Component | undefined) {
  const rulers: Ruler[] = []

  for (const axis of axes) {
    const cross = other(axis)

    for (const after of [false, true]) {
      const from = after ? end(frame, axis) : frame[axis]
      let best: { to: number; at: number; distance: number; span: number; name: string } | undefined

      for (const { element: peer } of peers) {
        const lo = Math.max(frame[cross], peer[cross]),
          hi = Math.min(end(frame, cross), end(peer, cross))

        const to = after ? peer[axis] : end(peer, axis)
        const distance = after ? to - from : from - to

        if (hi <= lo || distance < 0) continue

        if (!best || distance < best.distance || (distance === best.distance && hi - lo > best.span))
          best = { to, at: (lo + hi) / 2, distance, span: hi - lo, name: name(peer) }
      }

      const to = best?.to ?? (ancestor && (after ? end(ancestor, axis) : ancestor[axis]))

      if (to !== undefined && to !== from)
        rulers.push({
          axis,
          from,
          to,
          at: best?.at ?? (frame[cross] + end(frame, cross)) / 2,
          kind: best ? "gap" : "inset",
          side: side(axis, after),
          name: best?.name ?? (ancestor && name(ancestor)) ?? "",
        })
    }
  }

  return rulers
}

export function selectionMeasurements(index: Index, selected?: number) {
  const target = selected === undefined ? undefined : index.byIndex.get(selected)

  if (!target) return
  const el = target.element

  const data: Measurements = {
    target,
    children: [],
    bands: [],
    rulers: [],
  }

  if (!el.path || target.clip || !contains(index.screen, el) || index.truncated) return data
  const path = el.path.join("/")

  if (index.byPath.get(path) !== target) return data
  const children = index.siblings.get(path)

  if (children?.length) {
    if (!index.incomplete.has(path) && children.every((c) => contains(el, c.element))) {
      data.children = children.map((c) => c.element)
      data.bands = containerBands(el, data.children)
    }

    return data
  }

  const key = parent(el.path)

  if (key === undefined || index.incomplete.has(path)) return data
  const ancestor = index.byPath.get(key)

  if (!ancestor && index.byPath.has(key)) return data

  const peers = (index.siblings.get(key) ?? []).filter(
    (p) => p !== target && !p.clip && contains(index.screen, p.element),
  )

  data.rulers = nearest(
    el,
    peers,
    ancestor && !ancestor.clip && contains(index.screen, ancestor.element) && contains(ancestor.element, el)
      ? ancestor.element
      : undefined,
  )

  return data
}

export function compareMeasurements(index: Index, selected: Target, peerIndex?: number) {
  const peer = peerIndex === undefined ? undefined : index.byIndex.get(peerIndex)

  if (
    !peer ||
    peer === selected ||
    selected.clip ||
    peer.clip ||
    !contains(index.screen, selected.element) ||
    !contains(index.screen, peer.element)
  )
    return

  const a = selected.element,
    b = peer.element

  const rulers: Ruler[] = []

  for (const axis of axes) {
    const cross = other(axis)

    const lo = Math.max(a[cross], b[cross]),
      hi = Math.min(end(a, cross), end(b, cross))

    const track = hi >= lo ? (lo + hi) / 2 : b[cross] > a[cross] ? b[cross] : end(b, cross)

    const before = end(b, axis) <= a[axis],
      after = end(a, axis) <= b[axis]

    if (before || after) {
      const from = after ? end(a, axis) : a[axis],
        to = after ? b[axis] : end(b, axis)

      if (from !== to) rulers.push({ axis, from, to, at: track, kind: "gap", side: side(axis, after), name: name(b) })
      continue
    }

    for (const far of [false, true]) {
      const from = far ? end(a, axis) : a[axis],
        to = far ? end(b, axis) : b[axis]

      if (from !== to)
        rulers.push({
          axis,
          from,
          to,
          at: far ? end(b, cross) : b[cross],
          kind: "offset",
          side: side(axis, far),
          name: name(b),
        })
    }
  }

  return { peer, rulers }
}
