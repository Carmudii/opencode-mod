import { createMemo, createSignal } from "solid-js"
import { createKeyed, usePlugin, type PanelProps } from "@opencode/plugin/gui"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { LineCommentEditor } from "@opencode/ui/line-comment"
import type Simulator from "./index"

export default function EditComment(props: Pick<PanelProps, "session" | "screen"> & { id: string; onClose(): void }) {
  const ctx = usePlugin<typeof Simulator>()

  const card = createMemo(() => {
    if (ctx.sessions.current()?.visit !== props.session.visit) return

    return props.screen.composer.notes(ctx.id).find((item) => item.commentID === props.id)
  })

  const [text, write] = createSignal(card()?.comment ?? "")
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
    <Dialog size="normal" fit>
      <DialogHeader>
        <DialogTitleGroup title={ctx.t("editNote")} />
      </DialogHeader>
      <DialogBody>
        <LineCommentEditor
          label={ctx.t("editNote")}
          value={text()}
          selection={card()?.subtitle ?? card()?.label}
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
      </DialogBody>
    </Dialog>
  )
}
