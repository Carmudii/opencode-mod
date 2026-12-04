import { createMemo, createResource, createSignal, Show } from "solid-js"
import { createKeyed, Style, usePlugin, type PanelProps } from "@opencode/plugin/gui"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { LineCommentEditor } from "@opencode/ui/line-comment"
import { IosReview } from "@opencode/schema/ios-review"
import css from "./edit-comment.css?inline"
import type Simulator from "./index"

export default function EditComment(props: Pick<PanelProps, "session" | "screen"> & { id: string; onClose(): void }) {
  const ctx = usePlugin<typeof Simulator>()

  ctx.add(Style, css)

  const card = createMemo(() => {
    if (ctx.sessions.current()?.visit !== props.session.visit) return

    return props.screen.composer.notes(ctx.id).find((item) => item.commentID === props.id)
  })

  const [preview] = createResource(
    () => card()?.commentID,
    async (id) => ({
      id,
      src: await card()
        ?.imagePreview?.()
        .catch(() => undefined),
    }),
  )

  const crop = () => {
    if (preview.state !== "ready") return
    const result = preview.latest

    return result?.id === card()?.commentID ? result?.src : undefined
  }

  const target = createMemo(() => IosReview.composerDraft(card()))
  const path = () => target()?.viewHierarchy?.path ?? target()?.accessibilityPath?.path ?? target()?.path
  const delivery = () => props.screen.composer.delivery()
  const sendLabels = { send: "sendComment", steer: "steerComment", queue: "queueComment" } as const

  // Removal, delivery, or leaving this session dismisses the editor with its draft.
  createKeyed(() => !card(), props.onClose)

  function save(value: string, send: boolean) {
    const item = card()

    if (!item || !value.trim() || (send && !delivery())) return
    props.screen.composer.update(item.commentID, { comment: value.trim() })

    if (send) props.screen.composer.send(item.commentID)
    props.onClose()
  }

  return (
    <Dialog size="normal" fit class="sim-edit-comment">
      <DialogHeader>
        <DialogTitleGroup title={ctx.t("editNote")} />
      </DialogHeader>
      <DialogBody>
        <section class="sim-edit-target" aria-label={ctx.t("commentTarget")}>
          <Show when={crop()}>
            {(image) => <img src={image()} alt={ctx.t("screenshot") + " · " + card()?.label} />}
          </Show>
          <div>
            <div class="sim-edit-target-label">{ctx.t("commentTarget")}</div>
            <strong>{card()?.label}</strong>
            <Show when={target()?.target && target()?.target !== "element" && card()?.subtitle}>
              {(subject) => <p>{subject()}</p>}
            </Show>
            <Show when={target()?.identifier}>
              {(id) => (
                <p>
                  {ctx.t("identifier")} · {id()}
                </p>
              )}
            </Show>
            <Show when={path()?.join("/")}>
              {(value) => (
                <p>
                  {ctx.t("path")} · {value()}
                </p>
              )}
            </Show>
            <Show when={target()?.viewHierarchy?.frame}>
              {(frame) => <p>{ctx.t("measureSize", { value: `${frame().width} × ${frame().height} pt` })}</p>}
            </Show>
          </div>
        </section>
        <Show when={card()?.commentID} keyed>
          {(_id) => {
            const [text, write] = createSignal(card()?.comment ?? "")

            return (
              <LineCommentEditor
                label={ctx.t("editNote")}
                value={text()}
                rows={4}
                submitLabel={ctx.t("common.save")}
                onInput={write}
                onCancel={props.onClose}
                onSubmit={(value) => save(value, false)}
                alternateSubmit={{
                  label: ctx.t(sendLabels[delivery() ?? "send"]),
                  keys: [/(Mac|iPhone|iPad)/.test(navigator.platform) ? "⌘" : ctx.t("common.key.ctrl"), "⏎"],
                  disabled: !delivery(),
                  onSubmit: (value) => save(value, true),
                }}
              />
            )
          }}
        </Show>
      </DialogBody>
    </Dialog>
  )
}
