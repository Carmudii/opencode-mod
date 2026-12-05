import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { Style, usePlugin, type ComposerDelivery } from "@opencode/plugin/gui"
import type Simulator from "./index"
import { ReviewMeasurements, type ReviewFacts } from "./review-measurements"
import { Portal } from "solid-js/web"
import editorCss from "./review-editor.css?inline"
import { LineCommentEditor } from "@opencode/ui/line-comment"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

const sendLabels = { send: "sendComment", steer: "steerComment", queue: "queueComment" } as const

export function ReviewPopup(props: {
  at: CommentAnchor
  title: string
  facts: ReviewFacts
  selection: string
  preview?: string
  pending?: boolean
  blocked?: boolean
  value: string
  error: string
  saving: boolean
  onInput: (value: string) => void
  onSave: () => void
  onSend: () => void
  delivery?: ComposerDelivery
  onClose: () => void
  children: JSX.Element
}) {
  const ctx = usePlugin<typeof Simulator>()
  ctx.add(Style, editorCss)
  let popup!: HTMLDivElement
  const [top, setTop] = createSignal(props.at.y)
  const [left, setLeft] = createSignal(props.at.x)
  const [expanded, setExpanded] = createSignal(false)

  onMount(() => {
    const position = () => {
      const rect = popup.getBoundingClientRect()
      setLeft(Math.max(8, Math.min(props.at.x, window.innerWidth - rect.width - 8)))
      setTop(Math.max(8, Math.min(props.at.y, window.innerHeight - rect.height - 8)))
    }

    const observer = new ResizeObserver(position)
    observer.observe(popup)
    position()
    window.addEventListener("resize", position)
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("resize", position)
    })
  })

  return (
    <Portal>
      <div aria-hidden="true" class="fixed inset-0 z-50" onPointerDown={(event) => event.preventDefault()} />
      <div
        ref={popup}
        role="dialog"
        aria-label={ctx.t("note")}
        data-floating-overlay
        data-prevent-autofocus
        class="sim-field-scope fixed z-50 overflow-y-auto rounded-lg border border-border-weak-base bg-v2-background-bg-base shadow-[var(--v2-elevation-floating)]"
        style={{
          left: left() + "px",
          top: top() + "px",
          width: "min(30rem, calc(100vw - 16px))",
          "max-height": "calc(100dvh - 16px)",
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented || props.saving) return
          event.preventDefault()
          event.stopPropagation()
          props.onClose()
        }}
      >
        <figure class="m-0 flex min-w-0 items-center gap-3 px-3 py-2">
          <Show when={props.preview}>
            {(image) => (
              <img class="max-h-16 max-w-[30%] shrink-0 object-contain" src={image()} alt={props.selection} />
            )}
          </Show>
          <figcaption class="min-w-0 flex-1">
            <p class="truncate text-13-medium" title={props.title}>
              {props.title}
            </p>
            <ReviewMeasurements {...props.facts} />
          </figcaption>
        </figure>
        <div class="sim-review-editor mx-3 mb-2">
          <LineCommentEditor
            label={ctx.t("note")}
            rows={3}
            cancelLabel={ctx.t("cancelReview")}
            value={props.value}
            selection={props.selection}
            submitting={props.saving}
            submitDisabled={props.blocked}
            onInput={props.onInput}
            onCancel={props.onClose}
            onSubmit={props.onSave}
            alternateSubmit={{
              label: ctx.t(sendLabels[props.delivery ?? "send"]),
              keys: [/(Mac|iPhone|iPad)/.test(navigator.platform) ? "⌘" : "Ctrl", "⏎"],
              disabled: !props.delivery || props.blocked,
              onSubmit: props.onSend,
            }}
          />
        </div>
        <details class="px-3 pb-2 text-12-regular" onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary>Target and criteria</summary>
          <Show when={expanded()}>
            <div class="grid gap-2 py-2">{props.children}</div>
          </Show>
        </details>
        <Show when={props.pending}>
          <p role="status" class="px-3 pb-2 text-12-regular">
            {ctx.t("liveReviewChecking")}
          </p>
        </Show>
        <Show when={props.error}>
          <p role="alert" class="px-3 pb-2">
            {props.error}
          </p>
        </Show>
      </div>
    </Portal>
  )
}
