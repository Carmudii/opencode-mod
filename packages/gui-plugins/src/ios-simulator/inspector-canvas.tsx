import type { IosReview } from "@opencode/schema/ios-review"
import { createMemo, For, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import { RegionPicker } from "./region"
import { ReviewMarkers } from "./review"
import LayoutOverlay, { type LayoutState } from "./layout-overlay"
import type { Component } from "./review-evidence"
import { screenTargets, type SceneCapture } from "./debugger-scene"
import Viewport from "./viewport"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

export default function InspectorCanvas(props: {
  capture: SceneCapture
  selected?: number
  hover?: number
  layout?: LayoutState
  region?: Component
  drawing: boolean
  onSelect: (index: number) => void
  onComment: (index: number, anchor: CommentAnchor) => void
  pending: readonly IosReview.Draft[]
  onMarker: (index: number, id: string) => void
  onRegion: (element: Component, trigger: HTMLElement) => void
  onHover: (index: number | undefined) => void
}) {
  const ctx = usePlugin<typeof Simulator>()
  const shot = () => props.capture.shot
  let screen!: HTMLDivElement

  const onScreen = (el: Component) =>
    el.width > 0 &&
    el.height > 0 &&
    el.x < shot().width &&
    el.y < shot().height &&
    el.x + el.width > 0 &&
    el.y + el.height > 0

  const items = createMemo(() => {
    if (props.capture.native) return screenTargets(props.capture).filter(({ element }) => onScreen(element))

    return shot()
      .elements.map((element, index) => ({ element, index, clip: undefined }))
      .filter(({ element }) => onScreen(element))
      .sort(
        (a, b) =>
          b.element.width * b.element.height - a.element.width * a.element.height ||
          Number(!!a.element.identifier) - Number(!!b.element.identifier),
      )
  })

  const tabStop = createMemo(() => {
    const index = props.selected

    return items().some((item) => item.index === index) ? index : items()[0]?.index
  })

  const byPath = createMemo(() => {
    const nodes = new Map<string, Component | undefined>()

    for (const element of shot().elements) {
      if (!element.path) continue
      const path = element.path.join("/")
      nodes.set(path, nodes.has(path) ? undefined : element)
    }

    return nodes
  })

  const hovered = () => props.hover !== undefined && shot().elements[props.hover]

  const parent = createMemo(() => {
    const node = hovered()

    if (!node || !node.path) return

    for (let depth = node.path.length - 1; depth >= 0; depth--) {
      const ancestor = byPath().get(node.path.slice(0, depth).join("/"))

      if (ancestor && ancestor.width > 0 && ancestor.height > 0) return ancestor
    }
  })

  const bounds = (el: Component) => ({
    left: (el.x / shot().width) * 100 + "%",
    top: (el.y / shot().height) * 100 + "%",
    width: (el.width / shot().width) * 100 + "%",
    height: (el.height / shot().height) * 100 + "%",
  })

  return (
    <Viewport aspect={shot().width / shot().height} imageWidth={shot().width}>
      <div class="sim-screen" ref={screen} tabindex={-1} dir="ltr">
        <img src={shot().image} draggable={false} alt={ctx.t("screenshot")} />
        <For each={items()}>
          {({ element, index, clip }) => (
            <button
              type="button"
              class="sim-hit"
              style={{ ...bounds(element), "clip-path": clip }}
              aria-label={element.label || element.identifier || element.role || ctx.t("simTreeContainer")}
              aria-pressed={props.selected === index}
              aria-haspopup="dialog"
              tabindex={tabStop() === index ? 0 : -1}
              data-inspected={props.hover === index}
              onPointerEnter={() => props.onHover(index)}
              onPointerLeave={() => props.onHover(undefined)}
              onFocus={() => props.onHover(index)}
              onBlur={() => props.onHover(undefined)}
              onClick={() => props.onSelect(index)}
              onContextMenu={(event) => {
                event.preventDefault()
                props.onComment(index, { x: event.clientX, y: event.clientY, trigger: event.currentTarget })
              }}
              onKeyDown={(event) => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
                event.preventDefault()
                event.stopPropagation()
                const rect = event.currentTarget.getBoundingClientRect()
                props.onComment(index, {
                  x: rect.left + rect.width / 2,
                  y: rect.top + rect.height / 2,
                  trigger: event.currentTarget,
                })
              }}
            />
          )}
        </For>
        <Show when={parent()}>
          {(el) => <span class="sim-parent-outline" aria-hidden="true" style={bounds(el())} />}
        </Show>
        <LayoutOverlay width={shot().width} height={shot().height} state={props.layout} />
        <ReviewMarkers
          pending={props.pending}
          capture={props.capture}
          visible={(index) => items().some((item) => item.index === index)}
          onPick={props.onMarker}
        />
        <Show when={props.drawing}>
          <RegionPicker width={shot().width} height={shot().height} select={(el) => props.onRegion(el, screen)} />
        </Show>
        <Show when={props.region}>
          {(el) => <span class="sim-region-box" aria-hidden="true" style={bounds(el())} />}
        </Show>
      </div>
    </Viewport>
  )
}
