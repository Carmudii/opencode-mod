import type { Target } from "./measurements"
import type { Component, Snapshot } from "./review-evidence"

const scrollRole = /^(?:XCUIElementType|AX)?(?:ScrollView|CollectionView|Table)$/

type Shot = Pick<Snapshot, "width" | "height" | "elements">

type Rect = Pick<Component, "x" | "y" | "width" | "height">

export function accessibilityVisibleRects(shot: Shot) {
  const rects = new Map<number, Rect>()
  const viewports = new Map<string, Component>()

  for (const element of shot.elements) {
    if (element.path && scrollRole.test(element.role)) viewports.set(element.path.join("/"), element)
  }

  for (const [index, element] of shot.elements.entries()) {
    const { x, y, width, height, path } = element
    let left = x
    let top = y
    let right = x + width
    let bottom = y + height

    // XCTest reports a scrolled cell's full frame, including the portion behind adjacent controls.
    if (viewports.size && path) {
      for (let depth = 0; depth < path.length; depth++) {
        const parent = viewports.get(path.slice(0, depth).join("/"))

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
