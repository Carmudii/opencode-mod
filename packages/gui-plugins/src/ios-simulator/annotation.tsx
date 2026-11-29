import { Button } from "@opencode/ui/button"
import { usePlugin } from "@opencode/plugin/gui"
import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import type Simulator from "./index"
import {
  extend,
  ink,
  markPath,
  normalizedPoint,
  penWidth,
  renderPng,
  type Mark,
  type Point,
  type Tool,
} from "./annotation-drawing"

type Props = { image: string; onSave: (png: string) => Promise<void>; onClose: () => void }

export function AnnotationEditor(props: Props) {
  // Each saved screenshot owns its undo history, pending gesture and save attempt.
  return (
    <Show when={props.image || "invalid"} keyed>
      {(image) => <Drawing image={image} onSave={props.onSave} onClose={props.onClose} />}
    </Show>
  )
}

function Drawing(props: Props) {
  const ctx = usePlugin<typeof Simulator>()
  const help = createUniqueId()
  const [tool, choose] = createSignal<Tool>("freehand")
  const [marks, setMarks] = createSignal<Mark[]>([])
  const [draft, setDraft] = createSignal<Mark>()
  const [cursor, move] = createSignal<Point>({ x: 0.5, y: 0.5 })
  const [keyboard, showCursor] = createSignal(false)
  const [size, setSize] = createSignal<{ width: number; height: number }>()
  const [failed, setFailed] = createSignal(false)
  const [saveError, setSaveError] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let image!: HTMLImageElement
  let pointer: number | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const safe =
    props.image.length <= 1048576 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(props.image)

  const limit = () => marks().length >= 100

  const paths = createMemo(() => {
    const s = size()

    return s ? marks().map((m) => markPath(m, s.width, s.height)) : []
  })

  const pending = createMemo(() => {
    const s = size()
    const mark = draft()

    return s && mark ? markPath(mark, s.width, s.height) : ""
  })

  function start(p: Point) {
    if (busy() || limit()) return
    setSaveError(false)
    setDraft({ tool: tool(), points: [p] })
  }

  function update(p: Point) {
    move(p)
    setDraft((mark) => mark && extend(mark, p))
  }

  function finish() {
    const mark = draft()

    if (mark && (mark.tool === "freehand" || mark.points.length > 1)) setMarks([...marks(), mark])
    discard()
  }

  function discard() {
    pointer = undefined
    setDraft(undefined)
  }

  function key(e: KeyboardEvent) {
    if (busy() || pointer !== undefined) return
    const delta = e.shiftKey ? 0.1 : 0.01
    const p = cursor()

    if (e.key === "Escape") {
      if (!draft()) return
      discard()
    } else if (e.key === "Enter" || e.key === " ") {
      if (!e.repeat) {
        showCursor(true)

        if (draft()) finish()
        else start(p)
      }
    } else {
      const x = delta * (Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft"))
      const y = delta * (Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp"))

      if (!x && !y) return
      showCursor(true)
      update({ x: Math.min(1, Math.max(0, p.x + x)), y: Math.min(1, Math.max(0, p.y + y)) })
    }

    e.preventDefault()
    e.stopPropagation()
  }

  async function save() {
    if (busy() || !size() || draft() || !marks().length) return
    setBusy(true)
    setSaveError(false)

    try {
      const png = await renderPng(image, marks())

      if (disposed) return
      await props.onSave(png)

      if (!disposed) props.onClose()
    } catch {
      if (!disposed) setSaveError(true)
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const path = (d: string, width: number) => (
    <g fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d={d} stroke={ink.outline} stroke-width={width * 1.7} />
      <path d={d} stroke={ink.color} stroke-width={width} />
    </g>
  )

  return (
    <section aria-label={ctx.t("annotationEditor")} aria-busy={busy()} class="flex min-w-0 flex-col gap-2">
      <strong>{ctx.t("annotationEditor")}</strong>
      <div role="group" aria-label={ctx.t("annotationTools")} class="flex flex-wrap gap-1">
        <For each={["freehand", "arrow", "rectangle"] as const}>
          {(item) => (
            <Button
              type="button"
              size="small"
              variant={tool() === item ? "contrast" : "outline"}
              aria-pressed={tool() === item}
              disabled={busy() || !size()}
              onClick={() => {
                discard()
                choose(item)
              }}
            >
              {ctx.t(item)}
            </Button>
          )}
        </For>
      </div>
      <p id={help} class="text-12-regular text-text-weak">
        {ctx.t("annotationHelp")}
      </p>
      <Show when={safe && !failed()} fallback={<p role="alert">{ctx.t("annotationLoadError")}</p>}>
        <div style={{ position: "relative", width: "fit-content", "max-width": "100%" }}>
          <img
            ref={image}
            src={props.image}
            alt=""
            draggable={false}
            style={{ display: "block", "max-width": "100%", "max-height": "55vh", width: "auto", height: "auto" }}
            onLoad={() => setSize({ width: image.naturalWidth, height: image.naturalHeight })}
            onError={() => setFailed(true)}
          />
          <Show when={size()}>
            {(s) => (
              <button
                type="button"
                aria-label={ctx.t("annotationCanvas")}
                aria-describedby={help}
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  padding: 0,
                  border: 0,
                  background: "transparent",
                  cursor: "crosshair",
                  "touch-action": "none",
                }}
                disabled={busy()}
                onFocus={() => showCursor(true)}
                onBlur={() => {
                  showCursor(false)

                  if (pointer === undefined) discard()
                }}
                onKeyDown={key}
                onPointerDown={(e) => {
                  if (!e.isPrimary || e.button !== 0 || busy() || limit()) return
                  e.currentTarget.focus({ preventScroll: true })
                  showCursor(false)
                  pointer = e.pointerId
                  e.currentTarget.setPointerCapture(e.pointerId)
                  start(normalizedPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect()))
                }}
                onPointerMove={(e) => {
                  if (pointer === e.pointerId)
                    update(normalizedPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect()))
                }}
                onPointerUp={(e) => {
                  if (pointer !== e.pointerId) return
                  update(normalizedPoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect()))
                  finish()
                }}
                onPointerCancel={(e) => {
                  if (pointer === e.pointerId) discard()
                }}
                onLostPointerCapture={(e) => {
                  if (pointer === e.pointerId) discard()
                }}
              >
                <svg
                  aria-hidden="true"
                  width="100%"
                  height="100%"
                  viewBox={`0 0 ${s().width} ${s().height}`}
                  preserveAspectRatio="none"
                  style={{ display: "block", "pointer-events": "none" }}
                >
                  <For each={paths()}>{(d) => path(d, penWidth(s().width, s().height))}</For>
                  <Show when={pending()}>{(d) => path(d(), penWidth(s().width, s().height))}</Show>
                  <Show when={keyboard()}>
                    <circle
                      cx={cursor().x * s().width}
                      cy={cursor().y * s().height}
                      r={penWidth(s().width, s().height)}
                      fill="white"
                      stroke="black"
                    />
                  </Show>
                </svg>
              </button>
            )}
          </Show>
        </div>
      </Show>
      <span class="sr-only" role="status">
        {keyboard()
          ? ctx.t("annotationPosition", { x: Math.round(cursor().x * 100), y: Math.round(cursor().y * 100) })
          : ""}
      </span>
      <Show when={limit()}>
        <p role="status">{ctx.t("annotationLimit")}</p>
      </Show>
      <Show when={saveError()}>
        <p role="alert">{ctx.t("annotationSaveError")}</p>
      </Show>
      <div class="flex flex-wrap gap-1">
        <Button
          type="button"
          size="small"
          variant="outline"
          disabled={busy() || !marks().length}
          onClick={() => {
            discard()
            setMarks(marks().slice(0, -1))
          }}
        >
          {ctx.t("undoMark")}
        </Button>
        <Button
          type="button"
          size="small"
          variant="outline"
          disabled={busy() || !marks().length}
          onClick={() => {
            discard()
            setMarks([])
          }}
        >
          {ctx.t("resetMarks")}
        </Button>
        <Button type="button" size="small" disabled={busy()} onClick={props.onClose}>
          {ctx.t("cancelReview")}
        </Button>
        <Button
          type="button"
          size="small"
          variant="contrast"
          disabled={busy() || !size() || !marks().length || !!draft()}
          onClick={() => void save()}
        >
          {ctx.t("saveAnnotation")}
        </Button>
      </div>
    </section>
  )
}
