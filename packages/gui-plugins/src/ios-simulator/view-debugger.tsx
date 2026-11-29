import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import type { CommentAnchor } from "./inspector-canvas"
import type words from "./view-debugger-i18n"
import {
  corners,
  paintOrder,
  stackLayers,
  descendants,
  initialCamera,
  localImage,
  pickPlane,
  projector,
  textureMatrix,
  type Camera,
  type Point,
  type ViewDebuggerRow,
} from "./view-debugger-model"

type Props = {
  rows: readonly ViewDebuggerRow[]
  width: number
  height: number
  reference?: string
  selected?: number
  onSelect: (index: number) => void
  onComment: (index: number, anchor: CommentAnchor) => void
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

const styleMatrix = (points: readonly Point[], w: number, h: number) => {
  const matrix = textureMatrix(points, w, h)

  return matrix ? "matrix3d(" + matrix.join(",") + ")" : "scale(0)"
}

export default function ViewDebugger(props: Props) {
  const ctx = usePlugin<typeof Simulator>()
  // The host dictionary is registered by the panel adapter.
  const t = (key: keyof typeof words) => ctx.t(key)
  let stage!: HTMLDivElement
  const [size, setSize] = createSignal({ x: 1, y: 1 })
  const [camera, setCamera] = createSignal(initialCamera())
  const [pan, setPan] = createSignal(false)
  const [mode, setMode] = createSignal("both")
  const [low, setLow] = createSignal(0)
  const [high, setHigh] = createSignal<number>()
  const [root, setRoot] = createSignal<number>()
  const [hidden, setHidden] = createSignal(false)
  let raf = 0
  let next: Camera | undefined

  function change(transform: (value: Camera) => Camera) {
    next = transform(next ?? camera())

    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0

        if (next) setCamera(next)
        next = undefined
      })
  }

  onMount(() => {
    const observer = new ResizeObserver(() => setSize({ x: stage.clientWidth, y: stage.clientHeight }))
    observer.observe(stage)
    onCleanup(() => observer.disconnect())
  })
  onCleanup(() => cancelAnimationFrame(raf))

  const prepared = createMemo(() =>
    props.rows.flatMap((row) => {
      const quad = corners(row)

      return quad ? [{ row, quad, depth: Number.isFinite(row.depth) ? Math.max(0, row.depth ?? 0) : 0 }] : []
    }),
  )

  const maxDepth = createMemo(() => prepared().reduce((max, p) => Math.max(max, p.depth), 0))
  const minimum = () => Math.min(low(), maxDepth())
  const maximum = () => clamp(high() ?? maxDepth(), minimum(), maxDepth())

  const focused = createMemo(() => {
    const index = root()

    return index === undefined ? undefined : descendants(props.rows, index)
  })

  const selected = createMemo(() => props.rows.find((r) => r.index === props.selected))

  const spacing = createMemo(() => camera().spacing)

  const eligible = createMemo(() =>
    prepared().filter(
      (p) =>
        (hidden() || !p.row.hidden) &&
        (!focused() || focused()!.has(p.row.index)) &&
        p.depth >= minimum() &&
        p.depth <= maximum(),
    ),
  )

  const bounded = createMemo(() => {
    const list = eligible()

    if (list.length <= 600) return list
    const front = list.slice(-600)
    const pinned = list.find((p) => p.row.index === props.selected)

    if (pinned && !front.includes(pinned)) front[0] = pinned

    return front
  })

  const stacked = createMemo(() => stackLayers(bounded()))
  const layers = createMemo(() => paintOrder(stacked(), spacing()))
  const tiers = createMemo(() => stacked().reduce((max, layer) => Math.max(max, layer.tier), 0))

  const failed = new WeakMap<ViewDebuggerRow, string>()
  const [failures, setFailures] = createSignal(0)

  const textures = createMemo(() => {
    failures()
    const images = new Map<number, string>()

    let bytes = 0,
      limited = false

    function load(row: ViewDebuggerRow) {
      const src = localImage(row.image)

      if (!src || failed.get(row) === src || images.has(row.index)) return

      if (images.size >= 96 || bytes + src.length > 32 * 1024 * 1024) {
        limited = true

        return
      }

      images.set(row.index, src)
      bytes += src.length
    }

    const pinned = layers().find((p) => p.row.index === props.selected)

    if (pinned) load(pinned.row)

    for (const { row } of layers()) load(row)

    return { images, limited }
  })

  const images = () => textures().images

  const focusBox = createMemo(() => {
    const group = focused()

    if (!group) return

    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity

    let near = Infinity,
      far = -Infinity

    for (const plane of stacked()) {
      if (!group.has(plane.row.index) || (!hidden() && plane.row.hidden)) continue
      near = Math.min(near, plane.tier)
      far = Math.max(far, plane.tier)

      for (const point of plane.quad) {
        left = Math.min(left, point.x)
        right = Math.max(right, point.x)
        top = Math.min(top, point.y)
        bottom = Math.max(bottom, point.y)
      }
    }

    if (left < right && top < bottom) return { left, top, width: right - left, height: bottom - top, near, far }
  })

  const project = createMemo(() => {
    const box = focusBox()

    if (!box) return projector(props.width, props.height, size(), camera(), tiers())
    const project = projector(box.width, box.height, size(), camera(), box.far - box.near)
    const offset = box.near * spacing()

    return (point: Point, z: number) => project({ x: point.x - box.left, y: point.y - box.top }, z - offset)
  })

  function focusSubtree(index?: number) {
    setRoot(index)
    change((c) => ({ ...c, pan: { x: 0, y: 0 }, zoom: 1 }))
  }

  const planes = createMemo(() =>
    layers().map((p) => ({ index: p.row.index, quad: p.quad.map((point) => project()(point, p.tier * spacing())) })),
  )

  const reference = createMemo(() => localImage(props.reference))

  const summary = () => {
    if (images().size) return t("vdTextures")

    return t(reference() ? "vdBounds" : "vdViewBounds")
  }

  const points = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

  const base = createMemo(() =>
    [
      { x: 0, y: 0 },
      { x: props.width, y: 0 },
      { x: props.width, y: props.height },
      { x: 0, y: props.height },
    ].map((p) => project()(p, 0)),
  )

  const at = (x: number, y: number) => {
    const rect = stage.getBoundingClientRect()

    return pickPlane(planes(), { x: x - rect.left, y: y - rect.top })
  }

  function review(index: number, x: number, y: number) {
    props.onSelect(index)
    props.onComment(index, { x, y, trigger: stage })
  }

  function reset() {
    cancelAnimationFrame(raf)
    raf = 0
    next = undefined
    setCamera(initialCamera())
    setRoot(undefined)
    setLow(0)
    setHigh(undefined)
    setPan(false)
    setMode("both")
    setHidden(false)
  }

  const zoom = (factor: number) => change((c) => ({ ...c, zoom: clamp(c.zoom * factor, 0.25, 8) }))

  let drag:
    | { rows: readonly ViewDebuggerRow[]; id: number; start: Point; last: Point; panning: boolean; moved: boolean }
    | undefined

  function key(event: KeyboardEvent) {
    const list = planes()
    const i = list.findIndex((p) => p.index === props.selected)
    const plane = list[i]

    if ((event.shiftKey || event.altKey) && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft")
      const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp")

      if (event.shiftKey) change((c) => ({ ...c, pan: { x: c.pan.x + dx * 20, y: c.pan.y + dy * 20 } }))
      else change((c) => ({ ...c, yaw: clamp(c.yaw + dx * 5, -80, 80), pitch: clamp(c.pitch + dy * 5, -75, 75) }))
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : -1
      const start = i < 0 && step < 0 ? list.length : i
      const n = clamp(start + step, 0, list.length - 1)

      if (list[n]) props.onSelect(list[n].index)
    } else if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
      if (plane) {
        const rect = stage.getBoundingClientRect()
        review(
          plane.index,
          rect.left + clamp(plane.quad.reduce((s, p) => s + p.x, 0) / 4, 0, rect.width),
          rect.top + clamp(plane.quad.reduce((s, p) => s + p.y, 0) / 4, 0, rect.height),
        )
      }
    } else if (event.key === "Enter" && plane) props.onSelect(plane.index)
    else if (event.key === "Escape" && root() !== undefined) focusSubtree(undefined)
    else if (event.key === "+" || event.key === "=") zoom(1.2)
    else if (event.key === "-") zoom(1 / 1.2)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div class="sim-vd">
      <div class="sim-vd-tools">
        <Button size="small" aria-pressed={!pan()} onClick={() => setPan(false)}>
          {t("vdOrbit")}
        </Button>
        <Button size="small" aria-pressed={pan()} onClick={() => setPan(true)}>
          {t("vdPan")}
        </Button>
        <Button size="small" aria-label={t("vdZoomOut")} onClick={() => zoom(1 / 1.2)}>
          −
        </Button>
        <Button size="small" aria-label={t("vdZoomIn")} onClick={() => zoom(1.2)}>
          +
        </Button>
        <Button size="small" onClick={reset}>
          {t("vdReset")}
        </Button>
        <Button
          size="small"
          disabled={root() === undefined && !selected()}
          onClick={() => focusSubtree(root() === undefined ? props.selected : undefined)}
        >
          {t(root() === undefined ? "vdFocus" : "vdUnfocus")}
        </Button>
        <select aria-label={t("vdMode")} value={mode()} onChange={(e) => setMode(e.currentTarget.value)}>
          <option value="both">{t("vdBoth")}</option>
          <option value="contents">{t("vdContents")}</option>
          <option value="wire">{t("vdWire")}</option>
        </select>
      </div>
      <div
        ref={stage}
        class="sim-vd-stage"
        role="region"
        aria-label={t("vdStage")}
        aria-description={t("vdHelp")}
        tabindex={0}
        data-selected-index={props.selected}
        data-mode={mode()}
        data-pan={pan()}
        onKeyDown={key}
        on:wheel={(e) => {
          e.preventDefault()
          const units = [1, 16, size().y][e.deltaMode] ?? 1
          zoom(Math.exp(-clamp(e.deltaY * units, -200, 200) * 0.002))
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || (e.button !== 0 && e.button !== 1)) return
          stage.focus({ preventScroll: true })
          stage.setPointerCapture(e.pointerId)
          drag = {
            rows: props.rows,
            id: e.pointerId,
            start: { x: e.clientX, y: e.clientY },
            last: { x: e.clientX, y: e.clientY },
            panning: pan() || e.shiftKey || e.button === 1,
            moved: false,
          }
        }}
        onPointerMove={(e) => {
          if (!drag || e.pointerId !== drag.id) return

          if (!drag.moved && Math.hypot(e.clientX - drag.start.x, e.clientY - drag.start.y) < 4) return
          drag.moved = true

          const dx = e.clientX - drag.last.x,
            dy = e.clientY - drag.last.y

          drag.last = { x: e.clientX, y: e.clientY }

          if (drag.panning) change((c) => ({ ...c, pan: { x: c.pan.x + dx, y: c.pan.y + dy } }))
          else
            change((c) => ({ ...c, yaw: clamp(c.yaw + dx * 0.45, -80, 80), pitch: clamp(c.pitch - dy * 0.4, -75, 75) }))
        }}
        onPointerUp={(e) => {
          if (!drag || e.pointerId !== drag.id) return

          if (!drag.moved && drag.rows === props.rows && e.button === 0) {
            const hit = at(e.clientX, e.clientY)

            if (hit) props.onSelect(hit.index)
          }

          drag = undefined
        }}
        onLostPointerCapture={() => {
          drag = undefined
        }}
        onPointerCancel={() => {
          drag = undefined
        }}
        onDblClick={(e) => focusSubtree(at(e.clientX, e.clientY)?.index)}
        onContextMenu={(e) => {
          e.preventDefault()
          const hit = at(e.clientX, e.clientY)

          if (hit) review(hit.index, e.clientX, e.clientY)
        }}
      >
        <Show when={mode() !== "wire" && reference()}>
          {(src) => (
            <img
              class="sim-vd-reference"
              alt=""
              draggable={false}
              src={src()}
              style={{
                width: props.width + "px",
                height: props.height + "px",
                transform: styleMatrix(base(), props.width, props.height),
              }}
            />
          )}
        </Show>
        <For each={layers()}>
          {(p, i) => {
            const w = Math.max(1, p.row.frame.width || 1),
              h = Math.max(1, p.row.frame.height || 1)

            return (
              <div
                class="sim-vd-plane"
                aria-hidden="true"
                data-index={p.row.index}
                data-depth={p.row.depth}
                data-selected={props.selected === p.row.index}
                data-hidden={!!p.row.hidden}
                data-texture={images().has(p.row.index)}
                style={{ width: w + "px", height: h + "px", transform: styleMatrix(planes()[i()].quad, w, h) }}
              >
                <Show when={mode() !== "wire" && images().get(p.row.index)}>
                  {(src) => (
                    <img
                      src={src()}
                      draggable={false}
                      alt=""
                      onError={(event) => {
                        if (event.currentTarget.currentSrc !== src()) return
                        failed.set(p.row, src())
                        setFailures((n) => n + 1)
                      }}
                    />
                  )}
                </Show>
              </div>
            )
          }}
        </For>
        <Show when={!layers().length}>
          <span class="sim-vd-empty">{t("vdEmpty")}</span>
        </Show>
      </div>
      <div class="sim-vd-options">
        <label>
          {t("vdSpacing")}
          <input
            type="range"
            min="0"
            max="80"
            value={spacing()}
            onInput={(e) => change((c) => ({ ...c, spacing: e.currentTarget.valueAsNumber }))}
          />
        </label>
        <label>
          {t("vdMin")}
          <input
            type="range"
            min="0"
            max={maxDepth()}
            value={minimum()}
            onInput={(e) => setLow(Math.min(maximum(), e.currentTarget.valueAsNumber))}
          />
        </label>
        <label>
          {t("vdMax")}
          <input
            type="range"
            min="0"
            max={maxDepth()}
            value={maximum()}
            onInput={(e) => setHigh(Math.max(minimum(), e.currentTarget.valueAsNumber))}
          />
        </label>
        <label>
          <input type="checkbox" checked={hidden()} onChange={(e) => setHidden(e.currentTarget.checked)} />
          {t("vdHidden")}
        </label>
      </div>
      <div class="sim-vd-caption" role="status">
        <span>{summary()}</span>
        <Show when={selected()}>
          {(row) => (
            <span>
              {row().label} · {points.format(row().frame.width)} × {points.format(row().frame.height)} pt
              {" · "}
              {t("vdOrigin")} ({points.format(row().frame.x)}, {points.format(row().frame.y)})
              <Show when={row().depth !== undefined}>
                {" "}
                · {t("vdDepth")} {row().depth}
              </Show>
              <Show when={!corners(row())}> · {t("vdNoQuad")}</Show>
              <Show when={row().hidden}> · {t("vdHiddenLayer")}</Show>
              <Show when={!images().has(row().index)}> · {row().contentsReason || t("vdBoundsOnly")}</Show>
            </span>
          )}
        </Show>
        <Show when={textures().limited && mode() !== "wire"}>
          <span>{t("vdLimitedTextures")}</span>
        </Show>
        <Show when={eligible().length > layers().length}>
          <span>{t("vdLimited")}</span>
        </Show>
      </div>
    </div>
  )
}
