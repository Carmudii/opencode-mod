import type { IosReview } from "@opencode/schema/ios-review"
import { createMemo, For, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import { RegionPicker } from "./region"
import { ReviewMarkers } from "./review"
import LayoutOverlay, { type LayoutState } from "./layout-overlay"
import type { Component, Snapshot } from "./review-evidence"
import Viewport from "./viewport"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

export default function InspectorCanvas(props: {
  udid: string
  shot: Snapshot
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
  let screen!: HTMLDivElement
  const items = createMemo(() =>
    props.shot.elements
      .map((element, index) => ({ element, index }))
      .filter(({ element }) => element.width > 0 && element.height > 0)
      .sort(
        (a, b) =>
          b.element.width * b.element.height - a.element.width * a.element.height ||
          Number(!!a.element.identifier) - Number(!!b.element.identifier),
      ),
  )

  const byPath = createMemo(() => {
    const nodes = new Map<string, Component | undefined>()
    for (const element of props.shot.elements) {
      if (!element.path) continue
      const path = element.path.join("/")
      nodes.set(path, nodes.has(path) ? undefined : element)
    }
    return nodes
  })

  const hovered = () => props.hover !== undefined && props.shot.elements[props.hover]
  const parent = createMemo(() => {
    const node = hovered()
    if (!node || !node.path) return
    for (let depth = node.path.length - 1; depth >= 0; depth--) {
      const ancestor = byPath().get(node.path.slice(0, depth).join("/"))
      if (ancestor && ancestor.width > 0 && ancestor.height > 0) return ancestor
    }
  })

  const bounds = (el: Component) => ({
    left: (el.x / props.shot.width) * 100 + "%",
    top: (el.y / props.shot.height) * 100 + "%",
    width: (el.width / props.shot.width) * 100 + "%",
    height: (el.height / props.shot.height) * 100 + "%",
  })

  return (
    <>
      <Viewport aspect={props.shot.width / props.shot.height} imageWidth={props.shot.width}>
        <div class="sim-screen" ref={screen} tabindex={-1} dir="ltr">
          <img src={props.shot.image} draggable={false} alt={ctx.t("screenshot")} />
          <For each={items()}>
            {({ element, index }) => (
              <button
                type="button"
                class="sim-hit"
                style={bounds(element)}
                aria-label={element.label || element.identifier || element.role || ctx.t("simTreeContainer")}
                aria-pressed={props.selected === index}
                aria-haspopup="dialog"
                tabindex={
                  props.selected === index || (props.selected === undefined && items()[0]?.index === index) ? 0 : -1
                }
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
          <LayoutOverlay width={props.shot.width} height={props.shot.height} state={props.layout} />
          <ReviewMarkers pending={props.pending} shot={props.shot} udid={props.udid} onPick={props.onMarker} />
          <Show when={props.drawing}>
            <RegionPicker
              width={props.shot.width}
              height={props.shot.height}
              select={(el) => props.onRegion(el, screen)}
            />
          </Show>
          <Show when={props.region}>
            {(el) => <span class="sim-region-box" aria-hidden="true" style={bounds(el())} />}
          </Show>
        </div>
      </Viewport>
      <div class="sim-caption">
        <Show
          when={hovered()}
          fallback={
            <span>
              {props.shot.runtime} · {props.shot.width} × {props.shot.height} pt
            </span>
          }
        >
          {(el) => (
            <>
              <strong>
                {[el().role, el().label || el().identifier].filter(Boolean).join(" · ") || ctx.t("simTreeContainer")}
              </strong>
              <span>
                x {el().x}, y {el().y} · {el().width} × {el().height} pt
              </span>
            </>
          )}
        </Show>
      </div>
    </>
  )
}
