import type { IosReview } from "@opencode/schema/ios-review"
import { createMemo, createSelector, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { createKeyed, Style, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import type Simulator from "./index"
import { RegionPicker } from "./region"
import { ReviewMarkers } from "./review"
import LayoutOverlay, { type LayoutState } from "./layout-overlay"
import { elementLocator, matchingElement, type Component } from "./review-evidence"
import { relocateLayer, screenTargets, selectedLayer, type SceneCapture } from "./debugger-scene"
import { accessibilityTargets } from "./ax-screen-targets"
import Viewport from "./viewport"
import type { CameraMemory } from "./resume"
import MeasurementOverlay from "./measurement-overlay"
import type { Target } from "./measurements"
import measurementCss from "./measurement-overlay.css?inline"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

type HitList = { capture: SceneCapture; ordered: Target[]; byIndex: Map<number, Target> }

function sameHit(a: Target, b: Target) {
  const before = a.element
  const after = b.element

  return (
    a.clip === b.clip &&
    before.x === after.x &&
    before.y === after.y &&
    before.width === after.width &&
    before.height === after.height &&
    before.role === after.role &&
    before.label === after.label &&
    before.identifier === after.identifier &&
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
  onSelect: (index: number) => void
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

  const items = createMemo(() => {
    if (props.capture.native) return screenTargets(props.capture).filter(({ element }) => onScreen(element))

    return accessibilityTargets(shot())
  })

  // New Live trees often change just one label. Preserve the focusable buttons for every unchanged hit.
  const hits = createMemo((previous: HitList | undefined): HitList => {
    const capture = props.capture
    const before = previous?.capture

    const reuse =
      before &&
      before.udid === capture.udid &&
      before.scene === capture.scene &&
      !!before.native === !!capture.native &&
      before.shot.width === capture.shot.width &&
      before.shot.height === capture.shot.height

    const byIndex = new Map<number, Target>()

    const ordered = items().map((item) => {
      const prior = reuse && previous?.byIndex.get(item.index)

      const sameInstance =
        before?.native?.layers[item.index]?.instanceId === capture.native?.layers[item.index]?.instanceId

      const target = prior && sameInstance && sameHit(prior, item) ? prior : item
      byIndex.set(item.index, target)

      return target
    })

    return { capture, ordered, byIndex }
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

  function pick(index: number) {
    const selected = props.selected

    if (comparison() && selected !== undefined && selected !== index) {
      setComparing({ capture: props.capture, selected, peer: index })

      return
    }

    setComparing(undefined)

    if (selected === index) {
      props.onHover(undefined)
      props.onDeselect()
    } else props.onSelect(index)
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

  const bounds = (el: Component) => ({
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
        {({ element, index, clip }) => {
          const style = { ...bounds(element), "clip-path": clip }

          return (
            <button
              type="button"
              class="sim-hit"
              style={style}
              aria-label={element.label || element.identifier || element.role || ctx.t("simTreeContainer")}
              aria-pressed={selectedHit(index)}
              aria-haspopup="dialog"
              tabindex={tabStop(index) ? 0 : -1}
              data-inspected={hoveredHit(index)}
              onPointerEnter={() => props.onHover(index)}
              onPointerLeave={() => props.onHover(undefined)}
              onFocus={() => props.onHover(index)}
              onBlur={() => props.onHover(undefined)}
              onClick={() => pick(index)}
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
