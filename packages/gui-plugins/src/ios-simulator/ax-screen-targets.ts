import type { Target } from "./measurements"
import type { Component, Snapshot } from "./review-evidence"

const scrollRole = /^(?:XCUIElementType|AX)?(?:ScrollView|CollectionView|Table)$/

type Shot = Pick<Snapshot, "width" | "height" | "elements">

type Rect = Pick<Component, "x" | "y" | "width" | "height">

export function accessibilityVisibleRects(shot: Shot) {
  const rects = new Map<number, Rect>()
  const byPath = new Map<string, Component>()
  const viewports = new Map<string, Component>()

  for (const element of shot.elements) {
    if (!element.path) continue
    const key = element.path.join("/")
    byPath.set(key, element)

    if (scrollRole.test(element.role)) viewports.set(key, element)
  }

  // Custom AX elements sometimes keep their old screen frame while their same-sized host scrolls away.
  // A disjoint frame cannot locate that element if the host is clipped by its scrollport.
  const detached = new Set<string>()

  if (viewports.size) {
    for (const element of shot.elements) {
      const path = element.path

      if (!path?.length) continue
      const host = byPath.get(path.slice(0, -1).join("/"))

      if (!host || host.width !== element.width || host.height !== element.height) continue

      if (
        host.x < element.x + element.width &&
        element.x < host.x + host.width &&
        host.y < element.y + element.height &&
        element.y < host.y + host.height
      )
        continue

      for (let depth = 0; depth < path.length - 1; depth++) {
        const port = viewports.get(path.slice(0, depth).join("/"))

        if (!port) continue

        if (
          host.x < Math.max(0, port.x) ||
          host.y < Math.max(0, port.y) ||
          host.x + host.width > Math.min(shot.width, port.x + port.width) ||
          host.y + host.height > Math.min(shot.height, port.y + port.height)
        ) {
          detached.add(path.join("/"))
          break
        }
      }
    }
  }

  elements: for (const [index, element] of shot.elements.entries()) {
    const { x, y, width, height, path } = element
    let left = x
    let top = y
    let right = x + width
    let bottom = y + height

    // XCTest reports a scrolled cell's full frame, including the portion behind adjacent controls.
    if (viewports.size && path) {
      if (detached.has(path.join("/"))) continue

      for (let depth = 0; depth < path.length; depth++) {
        const key = path.slice(0, depth).join("/")

        if (detached.has(key)) continue elements
        const parent = viewports.get(key)

        if (!parent) continue
        left = Math.max(left, parent.x)
        top = Math.max(top, parent.y)
        right = Math.min(right, parent.x + parent.width)
        bottom = Math.min(bottom, parent.y + parent.height)
      }
    }

    if (Math.min(right, shot.width) <= Math.max(left, 0) || Math.min(bottom, shot.height) <= Math.max(top, 0)) continue

    rects.set(index, { x: left, y: top, width: right - left, height: bottom - top })
  }

  return rects
}

export function accessibilityTargets(shot: Shot, rects = accessibilityVisibleRects(shot)): Target[] {
  return Array.from(rects, ([index, rect]) => {
    const element = shot.elements[index]
    const { x, y, width, height } = element
    const left = rect.x - x
    const top = rect.y - y
    const right = width - left - rect.width
    const bottom = height - top - rect.height

    const clip =
      left || top || right || bottom
        ? `inset(${(top / height) * 100}% ${(right / width) * 100}% ${(bottom / height) * 100}% ${(left / width) * 100}%)`
        : undefined

    return { index, element, clip }
  }).sort(
    (a, b) =>
      b.element.width * b.element.height - a.element.width * a.element.height ||
      Number(!!a.element.identifier) - Number(!!b.element.identifier),
  )
}
