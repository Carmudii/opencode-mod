import { createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import type { CommentAnchor } from "./inspector-canvas"
import { screenRegions, type ScreenRect } from "./screen-regions"
import { bindTrackpadZoom } from "./trackpad-zoom"
import type words from "./view-debugger-i18n"
import {
  corners,
  drawingGroups,
  contains,
  paintOrder,
  stackLayers,
  descendants,
  initialCamera,
  localImage,
  screenImage,
  pickPlane,
  projector,
  unproject,
  zoomAt,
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
  const matrix = points.length === 4 ? textureMatrix(points, w, h) : undefined

  return matrix ? "matrix3d(" + matrix.join(",") + ")" : "scale(0)"
}

function clipRegions(rects: readonly ScreenRect[], x = 0, y = 0) {
  if (!rects.length) return "inset(50%)"
  const path = rects.map((r) => `M${r.x - x} ${r.y - y}h${r.width}v${r.height}h${-r.width}Z`).join("")

  return `path('${path}')`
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

  const stacked = createMemo(() => stackLayers(eligible()))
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

  function projection(c: Camera) {
    const box = focusBox()

    if (!box) return projector(props.width, props.height, size(), c, tiers())
    const project = projector(box.width, box.height, size(), c, box.far - box.near)
    const offset = box.near * c.spacing

    return (point: Point, z: number) => project({ x: point.x - box.left, y: point.y - box.top }, z - offset)
  }

  const project = createMemo(() => projection(camera()))

  function focusSubtree(index?: number) {
    cancelDrag()
    setRoot(index)
    change((c) => ({ ...c, pan: { x: 0, y: 0 }, zoom: 1 }))
  }

  const planes = createMemo(() =>
    layers().map((p) => ({
      index: p.row.index,
      z: p.tier * spacing(),
      quad: p.quad.map((point) => project()(point, p.tier * spacing())),
    })),
  )

  const reference = createMemo(() => screenImage(props.reference))
  const [bitmap, setBitmap] = createSignal<HTMLImageElement | undefined>(undefined, { equals: false })
  const imageId = "sim-vd-screen-" + createUniqueId()

  // At a shared projection, draw the original once to avoid seams between antialiased clips.
  // This only changes presentation; all measured planes remain available for picking.
  const flatContents = createMemo(
    () =>
      !!reference() &&
      mode() === "contents" &&
      root() === undefined &&
      minimum() === 0 &&
      maximum() === maxDepth() &&
      (spacing() === 0 || (camera().yaw === 0 && camera().pitch === 0)),
  )

  // Allocate visible pixels once for the capture, before focus and depth filters.
  const crops = createMemo(() => {
    if (!reference()) return
    const regions = screenRegions(props.rows, props.width, props.height)
    const faces = new Map<number, string>()

    for (const row of props.rows) {
      const rects = regions.byRow.get(row.index)

      if (rects?.length && row.frame) faces.set(row.index, clipRegions(rects, row.frame.x, row.frame.y))
    }

    return { faces, regions: regions.byRow, base: clipRegions(regions.base) }
  })

  const groups = createMemo(() => {
    const list = layers()

    return list.length <= 600 ? list : drawingGroups(list, images(), props.selected)
  })

  // Large captures share at most two raster runs around the individually selectable face.
  // Source rectangles stay in screenshot points while each tier receives the current camera transform.
  function paintRun(canvas: HTMLCanvasElement, start: number, end: number) {
    const brush = canvas.getContext("2d")

    if (!brush) return
    createKeyed(
      () => ({
        project: project(),
        image: bitmap(),
        regions: crops()?.regions,
        layers: layers(),
        spacing: spacing(),
        planes: planes(),
        mode: mode(),
        theme: ctx.appearance.mode(),
      }),
      (state) => {
        const { x, y } = size()
        const density = Math.min(window.devicePixelRatio || 1, 2, 2048 / Math.max(x, y, 1))
        const w = Math.max(1, Math.round(x * density))
        const h = Math.max(1, Math.round(y * density))

        if (canvas.width !== w) canvas.width = w

        if (canvas.height !== h) canvas.height = h
        brush.resetTransform()
        brush.clearRect(0, 0, w, h)
        const image = state.image

        if (!x || !y || !image || image.currentSrc !== reference() || !state.regions) return
        const sx = image.naturalWidth / props.width
        const sy = image.naturalHeight / props.height
        brush.strokeStyle = getComputedStyle(canvas).stroke
        let lastTier: number | undefined

        for (let i = start; i < Math.min(end, state.layers.length); i++) {
          const layer = state.layers[i]
          const pieces = state.regions.get(layer.row.index)

          if (layer.tier !== lastTier) {
            const z = layer.tier * state.spacing
            const a = state.project({ x: 0, y: 0 }, z)
            const b = state.project({ x: 1, y: 0 }, z)
            const c = state.project({ x: 0, y: 1 }, z)
            brush.setTransform(
              ((b.x - a.x) * w) / x,
              ((b.y - a.y) * h) / y,
              ((c.x - a.x) * w) / x,
              ((c.y - a.y) * h) / y,
              (a.x * w) / x,
              (a.y * h) / y,
            )
            lastTier = layer.tier
          }

          for (const r of pieces ?? []) {
            brush.drawImage(image, r.x * sx, r.y * sy, r.width * sx, r.height * sy, r.x, r.y, r.width, r.height)
          }

          if (state.mode === "contents") continue
          const quad = state.planes[i].quad
          brush.save()
          brush.setTransform(w / x, 0, 0, h / y, 0, 0)

          if (layer.row.hidden) {
            brush.setLineDash([3, 2])
            brush.globalAlpha = 0.55
          }

          brush.beginPath()
          brush.moveTo(quad[0].x, quad[0].y)

          for (let j = 1; j < quad.length; j++) brush.lineTo(quad[j].x, quad[j].y)
          brush.closePath()
          brush.stroke()
          brush.restore()
        }
      },
    )
  }

  const positions = createMemo(() => new Map(layers().map((layer, i) => [layer.row.index, i])))

  const summary = () => {
    if (images().size) return t("vdTextures")

    return t(crops()?.faces.size ? "vdScreenPixels" : reference() ? "vdBounds" : "vdViewBounds")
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

  const local = (x: number, y: number) => {
    const rect = stage.getBoundingClientRect()

    return { x: x - rect.left - stage.clientLeft, y: y - rect.top - stage.clientTop }
  }

  function at(x: number, y: number, cycle = false) {
    const point = local(x, y)
    const list = planes()
    const selected = cycle ? list.find((p) => p.index === props.selected && contains(p.quad, point)) : undefined

    const regions = crops()?.regions
    if (!cycle && regions && mode() !== "wire") {
      // A transparent AX wrapper in front of a visible face must not steal its click.
      for (let i = list.length - 1; i >= 0; i--) {
        const plane = list[i]
        const pieces = regions.get(plane.index)
        if (!pieces?.length || !contains(plane.quad, point)) continue
        const screen = unproject(project(), point, plane.z)
        if (
          screen &&
          pieces.some(
            (r) => screen.x >= r.x && screen.x < r.x + r.width && screen.y >= r.y && screen.y < r.y + r.height,
          )
        )
          return plane
      }
    }

    return pickPlane(list, point, selected)
  }

  function review(index: number, x: number, y: number) {
    props.onSelect(index)
    props.onComment(index, { x, y, trigger: stage })
  }

  function reset() {
    cancelDrag()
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

  const zoom = (factor: number, anchor = { x: size().x / 2, y: size().y / 2 }) =>
    change((c) => zoomAt(c, size(), factor, anchor))

  let drag:
    | {
        rows: readonly ViewDebuggerRow[]
        id: number
        start: Point
        last: Point
        anchor?: Point
        z: number
        panning: boolean
        moved: boolean
      }
    | undefined

  const touches = new Map<number, Point>()
  let pinching = false

  function pinch() {
    const [a, b] = touches.values()

    if (!a || !b) return

    return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) }
  }

  function releaseTouch(id: number) {
    touches.delete(id)

    if (!touches.size) pinching = false
  }

  let lastClick = false

  function cancelDrag() {
    for (const id of touches.keys()) if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id)
    touches.clear()
    pinching = false

    if (drag && stage.hasPointerCapture(drag.id)) stage.releasePointerCapture(drag.id)
    drag = undefined
    lastClick = false
  }

  onMount(() => {
    onCleanup(
      bindTrackpadZoom(
        stage,
        (factor, x, y) => zoom(factor, local(x, y)),
        () => touches.size === 0,
      ),
    )
    window.addEventListener("blur", cancelDrag)
    window.addEventListener("pagehide", cancelDrag)
    onCleanup(() => window.removeEventListener("pagehide", cancelDrag))
    onCleanup(() => window.removeEventListener("blur", cancelDrag))
  })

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
          if (e.ctrlKey) return
          e.preventDefault()
          const units = [1, 16, size().y][e.deltaMode] ?? 1

          if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
            change((c) => ({
              ...c,
              pan: { x: c.pan.x - (e.deltaX || e.deltaY) * units, y: c.pan.y - (e.shiftKey ? 0 : e.deltaY) * units },
            }))
          } else zoom(Math.exp(-clamp(e.deltaY * units, -200, 200) * 0.002), local(e.clientX, e.clientY))
        }}
        onPointerDown={(e) => {
          if (e.pointerType === "touch" && touches.size < 2) {
            touches.set(e.pointerId, local(e.clientX, e.clientY))
            stage.setPointerCapture(e.pointerId)

            if (touches.size === 2) {
              pinching = true
              lastClick = false
              drag = undefined

              return
            }
          }

          if (pinching || !e.isPrimary || (e.button !== 0 && e.button !== 1)) return

          if (drag) return
          const hit = at(e.clientX, e.clientY)
          stage.focus({ preventScroll: true })
          stage.setPointerCapture(e.pointerId)
          drag = {
            rows: props.rows,
            z: hit?.z ?? 0,
            anchor: hit && unproject(project(), local(e.clientX, e.clientY), hit.z),
            id: e.pointerId,
            start: { x: e.clientX, y: e.clientY },
            last: { x: e.clientX, y: e.clientY },
            panning: pan() || e.shiftKey || e.button === 1,
            moved: false,
          }
        }}
        onPointerMove={(e) => {
          if (touches.has(e.pointerId)) {
            const before = pinch()
            touches.set(e.pointerId, local(e.clientX, e.clientY))
            const after = pinch()

            if (pinching && before && after && before.distance >= 1 && after.distance >= 1)
              change((c) => zoomAt(c, size(), after.distance / before.distance, before.center, after.center))
          }

          if (!drag || e.pointerId !== drag.id) return

          if (drag.rows !== props.rows) {
            cancelDrag()

            return
          }

          if (!drag.moved && Math.hypot(e.clientX - drag.start.x, e.clientY - drag.start.y) < 4) return
          drag.moved = true

          const dx = e.clientX - drag.last.x,
            dy = e.clientY - drag.last.y

          drag.last = { x: e.clientX, y: e.clientY }

          if (drag.panning) change((c) => ({ ...c, pan: { x: c.pan.x + dx, y: c.pan.y + dy } }))
          else
            change((c) => {
              const rotated = {
                ...c,
                yaw: clamp(c.yaw + dx * 0.45, -80, 80),
                pitch: clamp(c.pitch - dy * 0.4, -75, 75),
              }

              if (!drag?.anchor) return rotated
              const point = projection(rotated)(drag.anchor, drag.z)
              const cursor = local(e.clientX, e.clientY)

              return {
                ...rotated,
                pan: { x: rotated.pan.x + cursor.x - point.x, y: rotated.pan.y + cursor.y - point.y },
              }
            })
        }}
        onPointerUp={(e) => {
          releaseTouch(e.pointerId)

          if (!drag || e.pointerId !== drag.id) return

          const click = !drag.moved && Math.hypot(e.clientX - drag.start.x, e.clientY - drag.start.y) < 4
          lastClick = click && drag.rows === props.rows

          if (lastClick && e.button === 0) {
            const hit = at(e.clientX, e.clientY, e.altKey)

            if (hit) props.onSelect(hit.index)
          }

          drag = undefined
        }}
        onLostPointerCapture={(e) => {
          releaseTouch(e.pointerId)

          if (drag?.id === e.pointerId) cancelDrag()
        }}
        onPointerCancel={(e) => {
          releaseTouch(e.pointerId)

          if (drag?.id === e.pointerId) cancelDrag()
        }}
        onDblClick={(e) => {
          if (lastClick && !e.altKey) focusSubtree(at(e.clientX, e.clientY)?.index)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          const hit = at(e.clientX, e.clientY)

          if (hit) review(hit.index, e.clientX, e.clientY)
        }}
      >
        <Show when={mode() !== "wire" && reference()}>
          {(src) => (
            <>
              <svg width="0" height="0" aria-hidden="true" class="sim-vd-defs">
                <defs>
                  <image
                    id={imageId}
                    href={src()}
                    width={props.width}
                    height={props.height}
                    preserveAspectRatio="none"
                  />
                </defs>
              </svg>
              <img
                class="sim-vd-reference"
                hidden={root() !== undefined || minimum() > 0}
                alt=""
                draggable={false}
                src={src()}
                onLoad={(event) => setBitmap(event.currentTarget)}
                style={{
                  width: props.width + "px",
                  height: props.height + "px",
                  "clip-path": flatContents() ? undefined : crops()?.base,
                  transform: styleMatrix(base(), props.width, props.height),
                }}
              />
            </>
          )}
        </Show>
        <For each={groups()}>
          {(group) => {
            if ("start" in group) {
              const raster = () =>
                !flatContents() && mode() !== "wire" && crops() && bitmap()?.currentSrc === reference()

              const paths = createMemo(() => {
                if (raster() || (mode() === "contents" && crops())) return { visible: "", hidden: "" }

                const visible: string[] = [],
                  hidden: string[] = []

                const projected = planes(),
                  rows = layers()

                for (let i = group.start; i < group.end; i++) {
                  const plane = projected[i]

                  if (!plane) continue
                  const d = "M" + plane.quad.map((p) => p.x.toFixed(2) + "," + p.y.toFixed(2)).join("L") + "Z"
                  const destination = rows[i].row.hidden ? hidden : visible
                  destination.push(d)
                }

                return { visible: visible.join(""), hidden: hidden.join("") }
              })

              return (
                <>
                  <Show when={raster()}>
                    <canvas
                      class="sim-vd-raster"
                      aria-hidden="true"
                      ref={(el) => paintRun(el, group.start, group.end)}
                    />
                  </Show>
                  <svg class="sim-vd-wires" aria-hidden="true" data-wire-count={group.end - group.start}>
                    <path d={paths().visible} />
                    <path d={paths().hidden} stroke-dasharray="3 2" opacity="0.55" />
                  </svg>
                </>
              )
            }

            const p = group

            const w = p.row.frame?.width || 1,
              h = p.row.frame?.height || 1

            return (
              <div
                class="sim-vd-plane"
                aria-hidden="true"
                data-index={p.row.index}
                data-depth={p.row.depth}
                data-selected={props.selected === p.row.index}
                data-hidden={!!p.row.hidden}
                data-screen-pixels={crops()?.faces.has(p.row.index)}
                data-texture={images().has(p.row.index)}
                style={{
                  width: w + "px",
                  height: h + "px",
                  transform: styleMatrix(planes()[positions().get(p.row.index) ?? -1]?.quad ?? [], w, h),
                }}
              >
                <Show when={!flatContents() && mode() !== "wire" && crops()?.faces.get(p.row.index)}>
                  {(clip) => (
                    <svg class="sim-vd-crop" style={{ "clip-path": clip() }} aria-hidden="true">
                      <use href={"#" + imageId} x={-(p.row.frame?.x ?? 0)} y={-(p.row.frame?.y ?? 0)} />
                    </svg>
                  )}
                </Show>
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
              {row().label}
              <Show when={row().frame}>
                {(frame) => (
                  <>
                    {" "}
                    · {points.format(frame().width)} × {points.format(frame().height)} pt · {t("vdOrigin")} (
                    {points.format(frame().x)}, {points.format(frame().y)})
                  </>
                )}
              </Show>
              <Show when={row().depth !== undefined}>
                {" "}
                · {t("vdDepth")} {row().depth}
              </Show>
              <Show when={!corners(row())}> · {t("vdNoQuad")}</Show>
              <Show when={row().hidden}> · {t("vdHiddenLayer")}</Show>
              <Show when={!images().has(row().index)}>
                {" "}
                · {crops()?.faces.has(row().index) ? t("vdScreenCrop") : row().contentsReason || t("vdBoundsOnly")}
              </Show>
            </span>
          )}
        </Show>
        <Show when={textures().limited && mode() !== "wire"}>
          <span>{t("vdLimitedTextures")}</span>
        </Show>
      </div>
    </div>
  )
}
