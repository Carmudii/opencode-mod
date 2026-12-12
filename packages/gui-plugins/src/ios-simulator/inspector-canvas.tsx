import type { IosReview } from "@opencode/schema/ios-review"
import { createMemo, createSelector, createSignal, For, Index, onCleanup, Show, type JSX } from "solid-js"
import { createKeyed, Style, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import type Simulator from "./index"
import { RegionPicker } from "./region"
import { ReviewMarkers } from "./review"
import LayoutOverlay, { type LayoutState } from "./layout-overlay"
import {
  conflictingApplications,
  elementLocator,
  matchingElement,
  selectionGroups,
  type Component,
} from "./review-evidence"
import { relocateLayer, screenTargets, selectedLayer, type SceneCapture } from "./debugger-scene"
import { accessibilityTargets, accessibilityVisibleRects } from "./ax-screen-targets"
import Viewport from "./viewport"
import type { CameraMemory } from "./resume"
import MeasurementOverlay from "./measurement-overlay"
import type { Target } from "./measurements"
import measurementCss from "./measurement-overlay.css?inline"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

type HitList = { capture: SceneCapture; ordered: Target[]; byIndex: Map<number, Target>; current: Map<number, Target> }

function sameSlot(a: Target, b: Target) {
  const before = a.element
  const after = b.element

  return (
    before.role === after.role &&
    !!before.path &&
    before.path.length === after.path?.length &&
    before.path.every((v, i) => v === after.path?.[i])
  )
}

export type InspectorOverlayProps = {
  capture: SceneCapture
  pairedImage?: string
  selected?: number
  hover?: number
  layout?: LayoutState
  region?: Component
  drawing: boolean
  onDeselect: () => void
  others?: ReadonlySet<number>
  onSelect: (index: number, shift: boolean) => void
  onComment: (index: number, anchor: CommentAnchor) => void
  pending: readonly IosReview.Draft[]
  onMarker: (index: number, id: string) => void
  onRegion: (element: Component, trigger: HTMLElement) => void
  onHover: (index: number | undefined) => void
  onTools?: (tools: JSX.Element | undefined) => void
}

export function InspectorOverlay(props: InspectorOverlayProps) {
  const ctx = usePlugin<typeof Simulator>()
  ctx.add(Style, measurementCss)
  const shot = () => props.capture.shot
  let screen!: HTMLDivElement

  const onScreen = (el: Component) =>
    el.width > 0 &&
    el.height > 0 &&
    el.x < shot().width &&
    el.y < shot().height &&
    el.x + el.width > 0 &&
    el.y + el.height > 0

  const visible = createMemo(() => (props.capture.native ? undefined : accessibilityVisibleRects(shot())))

  const items = createMemo(() => {
    if (props.capture.native) return screenTargets(props.capture).filter(({ element }) => onScreen(element))

    return accessibilityTargets(shot(), visible())
  })

  // Keep the DOM button for a carousel slot. The row and its selection can change independently.
  const hits = createMemo((previous: HitList | undefined): HitList => {
    const capture = props.capture
    const before = previous?.capture

    const reuse =
      before &&
      before.udid === capture.udid &&
      before.scene === capture.scene &&
      !!before.native === !!capture.native &&
      before.native?.scene.runtimeSessionId === capture.native?.scene.runtimeSessionId &&
      before.native?.scene.bundleId === capture.native?.scene.bundleId &&
      before.native?.scene.buildId === capture.native?.scene.buildId &&
      before.shot.width === capture.shot.width &&
      before.shot.height === capture.shot.height &&
      !conflictingApplications(before.shot, capture.shot)

    const byIndex = new Map<number, Target>()

    const ordered = items().map((item) => {
      const prior = reuse && previous?.byIndex.get(item.index)

      const target = prior && sameSlot(prior, item) ? prior : item
      byIndex.set(item.index, target)

      return target
    })

    return { capture, ordered, byIndex, current: new Map(items().map((item) => [item.index, item])) }
  })

  const hoverTarget = createMemo(() => {
    const index = props.hover

    return index === undefined ? undefined : hits().byIndex.get(index)
  })

  const [paintedHover, paintHover] = createSignal<Target>()
  // Pointer leave/enter and keyboard blur/focus can all occur within the same frame.

  function scheduleHover(target?: Target) {
    const frame = requestAnimationFrame(() => paintHover(target))
    onCleanup(() => cancelAnimationFrame(frame))
  }

  createKeyed(hoverTarget, scheduleHover, { otherwise: () => scheduleHover() })

  const hoveredIndex = createMemo(() => {
    const item = paintedHover()

    if (item && hits().byIndex.get(item.index) === item) return item.index
  })

  const [comparing, setComparing] = createSignal<{ capture: SceneCapture; selected: number; peer?: number }>()

  function relocate(before: SceneCapture, index: number | undefined) {
    const now = props.capture

    if (index === undefined || now.udid !== before.udid || now.scene !== before.scene) return

    if (before === now) return index

    if (before.native || now.native) {
      const layer = selectedLayer(before, index)

      return layer && relocateLayer(layer, now)
    }

    const element = before.shot.elements[index]

    if (element) return matchingElement(now.shot, elementLocator(before.shot, element))
  }

  const comparison = createMemo(() => {
    const state = comparing()

    if (
      state &&
      !props.drawing &&
      props.selected !== undefined &&
      relocate(state.capture, state.selected) === props.selected
    )
      return state
  })

  const peer = createMemo(() => {
    const state = comparison()

    return state ? relocate(state.capture, state.peer) : hoveredIndex()
  })

  const tools = (
    <Show when={props.selected !== undefined && !props.drawing}>
      <Button
        size="small"
        class="sim-measure-touch-tool"
        aria-pressed={!!comparison()}
        onClick={() => {
          const selected = props.selected
          setComparing(!comparison() && selected !== undefined ? { capture: props.capture, selected } : undefined)
        }}
      >
        {ctx.t("measureCompare")}
      </Button>
    </Show>
  )

  props.onTools?.(tools)
  onCleanup(() => props.onTools?.(undefined))

  function pick(index: number, clicks: number, shift: boolean) {
    const selected = props.selected

    if (comparison() && selected !== undefined && selected !== index) {
      setComparing({ capture: props.capture, selected, peer: index })

      return
    }

    setComparing(undefined)

    if (!shift && selected === index && (clicks === 2 || clicks === 0)) {
      props.onHover(undefined)
      props.onDeselect()
    } else if (shift || selected !== index || props.others?.size) props.onSelect(index, shift)
  }

  const selectedHit = createSelector(() => props.selected)
  const hoveredHit = createSelector(hoveredIndex)

  const tabStop = createSelector(() => {
    const index = props.selected

    return index !== undefined && hits().byIndex.has(index) ? index : hits().ordered[0]?.index
  })

  const ancestorAt = createMemo(() => {
    const elements = shot().elements
    let nodes: Map<string, Component | undefined> | undefined

    return (key: string) => {
      if (!nodes) {
        nodes = new Map()

        for (const element of elements) {
          if (!element.path) continue
          const path = element.path.join("/")
          nodes.set(path, nodes.has(path) ? undefined : element)
        }
      }

      return nodes.get(key)
    }
  })

  const hovered = () => {
    const index = hoveredIndex()

    return index === undefined ? undefined : shot().elements[index]
  }

  const parent = createMemo(() => {
    const node = hovered()

    if (!node || !node.path) return

    for (let depth = node.path.length - 1; depth >= 0; depth--) {
      const ancestor = ancestorAt()(node.path.slice(0, depth).join("/"))

      if (ancestor && ancestor.width > 0 && ancestor.height > 0) return ancestor
    }
  })

  const groups = createMemo(() => {
    const pins = props.others

    if (!pins?.size) return
    const primary = props.selected
    const rects = visible()
    const targets = items().filter(({ index }) => index === primary || pins.has(index))

    return selectionGroups(
      shot(),
      rects ? targets.map(({ index }) => ({ index, element: rects.get(index)! })) : targets,
    )
  })

  const bounds = (el: Pick<Component, "x" | "y" | "width" | "height">) => ({
    left: (el.x / shot().width) * 100 + "%",
    top: (el.y / shot().height) * 100 + "%",
    width: (el.width / shot().width) * 100 + "%",
    height: (el.height / shot().height) * 100 + "%",
  })

  return (
    <div
      class="sim-inspection-overlay"
      style={
        props.pairedImage
          ? { "background-image": `url("${props.pairedImage}")`, "background-size": "100% 100%" }
          : undefined
      }
      ref={screen}
      tabindex={-1}
      dir="ltr"
    >
      <For each={hits().ordered}>
        {(key) => {
          const { index } = key

          // Keep the button under a press mounted while its carousel changes position.
          const target = createMemo(() => hits().current.get(index) ?? key, undefined, {
            equals: (a, b) =>
              a.element.label === b.element.label &&
              a.element.identifier === b.element.identifier &&
              a.clip === b.clip &&
              a.element.x === b.element.x &&
              a.element.y === b.element.y &&
              a.element.width === b.element.width &&
              a.element.height === b.element.height,
          })

          const element = () => target().element
          const instance = () => props.capture.native?.layers[index]?.instanceId
          let press: { x: number; y: number; element: Component; instance?: string } | undefined

          return (
            <button
              type="button"
              class="sim-hit"
              style={{ ...bounds(target().element), "clip-path": target().clip }}
              aria-label={element().label || element().identifier || element().role || ctx.t("simTreeContainer")}
              aria-pressed={selectedHit(index) || !!props.others?.has(index)}
              aria-haspopup="dialog"
              tabindex={tabStop(index) ? 0 : -1}
              data-inspected={hoveredHit(index)}
              data-grouped={groups()?.grouped.has(index)}
              onPointerDown={(event) => {
                if (!event.isPrimary || event.button !== 0) return
                press = { x: event.clientX, y: event.clientY, element: element(), instance: instance() }
                event.currentTarget.setPointerCapture(event.pointerId)
              }}
              onPointerEnter={() => props.onHover(index)}
              onPointerLeave={() => props.onHover(undefined)}
              onFocus={() => props.onHover(index)}
              onBlur={() => props.onHover(undefined)}
              onClick={(event) => {
                const start = press
                press = undefined

                if (event.detail && start) {
                  if (Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6) return

                  const replaced =
                    start.instance !== instance() ||
                    start.element.identifier !== element().identifier ||
                    start.element.label !== element().label

                  // Pointer capture follows movement. A different record must still be under the cursor.
                  if (replaced && document.elementFromPoint(event.clientX, event.clientY) !== event.currentTarget)
                    return
                }

                pick(index, event.detail, event.shiftKey)
              }}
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
          )
        }}
      </For>
      <Index each={groups()?.frames}>
        {(frame) => <span class="sim-selection-group" aria-hidden="true" style={bounds(frame())} />}
      </Index>
      <Show when={parent()}>{(el) => <span class="sim-parent-outline" aria-hidden="true" style={bounds(el())} />}</Show>
      <Show when={!props.drawing && props.selected !== undefined ? { index: props.selected } : undefined}>
        {(active) => (
          <MeasurementOverlay capture={props.capture} targets={items()} selected={active().index} peer={peer()} />
        )}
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
      <Show when={props.region}>{(el) => <span class="sim-region-box" aria-hidden="true" style={bounds(el())} />}</Show>
    </div>
  )
}

export default function InspectorCanvas(
  props: InspectorOverlayProps & { camera: CameraMemory; scrollPicture?: string; scrollPending?: boolean },
) {
  const ctx = usePlugin<typeof Simulator>()
  const [tools, setTools] = createSignal<JSX.Element>()
  const shot = () => props.capture.shot

  return (
    <Viewport
      memory={props.camera}
      udid={props.capture.udid}
      aspect={shot().width / shot().height}
      imageWidth={shot().width}
      dragToPan={!props.drawing}
      trackpadZoom
      tools={tools()}
    >
      <div class="sim-screen" tabindex={-1} dir="ltr">
        <Show
          when={!props.scrollPicture && props.capture.presented}
          keyed
          fallback={<img src={props.scrollPicture ?? shot().image} draggable={false} alt={ctx.t("screenshot")} />}
        >
          {(image) => {
            image.draggable = false
            image.className = ""
            image.alt = ctx.t("screenshot")

            return image
          }}
        </Show>
        <Show when={!props.scrollPending}>
          <InspectorOverlay {...props} onTools={(value) => setTools(() => value)} />
        </Show>
      </div>
    </Viewport>
  )
}
