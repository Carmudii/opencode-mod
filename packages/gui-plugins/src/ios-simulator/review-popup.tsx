import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { usePlugin, type ComposerDelivery } from "@opencode/plugin/gui"
import type Simulator from "./index"
import { Portal } from "solid-js/web"
import { LineCommentEditor } from "@opencode/ui/line-comment"

export type CommentAnchor = { x: number; y: number; trigger: HTMLElement }

const sendLabels = { send: "sendComment", steer: "steerComment", queue: "queueComment" } as const

export function ReviewPopup(props: {
  at: CommentAnchor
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

    const outside = (event: PointerEvent) => {
      if (props.saving || event.composedPath().includes(popup)) return
      props.onClose()
    }

    const observer = new ResizeObserver(position)
    observer.observe(popup)
    position()
    window.addEventListener("resize", position)
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("resize", position)
      document.removeEventListener("pointerdown", outside, true)
    })
  })

  return (
    <Portal>
      <div
        ref={popup}
        role="dialog"
        aria-label={ctx.t("note")}
        data-floating-overlay
        data-prevent-autofocus
        class="fixed z-50 overflow-y-auto rounded-lg border border-border-weak-base bg-v2-background-bg-layer-01 shadow-[var(--v2-elevation-floating)]"
        style={{
          left: left() + "px",
          top: top() + "px",
          width: "min(24rem, calc(100vw - 16px))",
          "max-height": "calc(100dvh - 16px)",
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented || props.saving) return
          event.preventDefault()
          event.stopPropagation()
          props.onClose()
        }}
      >
        <Show when={props.preview}>
          {(image) => <img class="mx-3 mt-2 max-h-16 max-w-[90%] object-contain" src={image()} alt={props.selection} />}
        </Show>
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
