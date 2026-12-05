import { createMemo, createResource, createSignal, Show } from "solid-js"
import { createKeyed, Style, usePlugin, type PanelProps } from "@opencode/plugin/gui"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Button } from "@opencode/ui/button"
import { IconButton } from "@opencode/ui/icon-button"
import { createStore } from "solid-js/store"
import { LineCommentEditor } from "@opencode/ui/line-comment"
import { IosReview } from "@opencode/schema/ios-review"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Option, Schema } from "effect"
import { ReviewMeasurements } from "./review-measurements"
import css from "./edit-comment.css?inline"
import type Simulator from "./index"

const readAX = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ax: Schema.Struct({
        frame: IosSimulator.ViewLayerOutput.fields.layer.fields.bounds,
        role: Schema.optionalKey(Schema.String),
        label: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
)

export default function EditComment(props: Pick<PanelProps, "session" | "screen"> & { id: string; onClose(): void }) {
  const ctx = usePlugin<typeof Simulator>()

  ctx.add(Style, css)

  const [selected, select] = createSignal(props.id)
  const [edits, edit] = createStore<Record<string, string | undefined>>({})

  const cards = createMemo(() =>
    ctx.sessions.current()?.visit === props.session.visit ? props.screen.composer.notes(ctx.id) : [],
  )

  const index = () => cards().findIndex((item) => item.commentID === selected())
  const card = () => cards()[index()]
  const invalid = () => cards().some((item) => edits[item.commentID]?.trim() === "")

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
  const facts = createMemo(() => {
    const row = target()
    const view = row?.viewHierarchy
    const ax = row?.properties ? Option.getOrUndefined(readAX(row.properties))?.ax : undefined
    return {
      frame: view ? view.frame : ax?.frame,
      screen: row?.screen,
      source:
        view?.kind === "sdk"
          ? "UIKit SDK"
          : ax || view || row?.accessibilityPath
            ? "Accessibility snapshot"
            : undefined,
      role: view?.kind === "sdk" ? view.className : ax?.role,
      identifier: row?.identifier,
      label: ax?.label !== card()?.label ? ax?.label : undefined,
      path: view?.path ?? row?.accessibilityPath?.path ?? row?.path,
    }
  })
  const delivery = () => props.screen.composer.delivery()
  const sendLabels = { send: "sendComment", steer: "steerComment", queue: "queueComment" } as const

  // Removal, delivery, or leaving this session dismisses the editor with its draft.
  createKeyed(() => !card(), props.onClose)

  function remove() {
    const item = card()

    if (!item) return
    const adjacent = cards()[index() + 1] ?? cards()[index() - 1]

    if (adjacent) select(adjacent.commentID)
    props.screen.composer.detach(item.commentID)
  }

  function save(value: string, send: boolean) {
    const item = card()

    if (!item || !value.trim() || invalid() || (send && !delivery())) return

    for (const note of cards()) {
      const changed = note.commentID === item.commentID ? value.trim() : edits[note.commentID]?.trim()

      if (changed !== undefined && changed !== note.comment)
        props.screen.composer.update(note.commentID, { comment: changed })
    }

    if (send) props.screen.composer.send(item.commentID)
    props.onClose()
  }

  return (
    <Dialog size="normal" fit class="sim-edit-comment sim-field-scope" containerClass="sim-edit-surface">
      <DialogHeader>
        <DialogTitleGroup title={ctx.t("editNote")} />
      </DialogHeader>
      <DialogBody>
        <section class="sim-edit-target" aria-label={ctx.t("commentTarget")}>
          <Show when={crop()}>
            {(image) => <img src={image()} alt={ctx.t("screenshot") + " · " + card()?.label} />}
          </Show>
          <div class="sim-edit-details">
            <div class="sim-edit-target-header">
              <span class="sim-edit-target-label">{ctx.t("commentTarget")}</span>
              <Show when={cards().length > 1}>
                <div class="sim-edit-navigation">
                  <IconButton
                    variant="ghost"
                    aria-label={ctx.t("previousComment")}
                    title={ctx.t("previousComment")}
                    icon={<ctx.ui.Icon name="chevron-left" />}
                    disabled={index() <= 0}
                    onClick={() => select(cards()[index() - 1].commentID)}
                  />
                  <span aria-live="polite">
                    {index() + 1} / {cards().length}
                  </span>
                  <IconButton
                    variant="ghost"
                    aria-label={ctx.t("nextComment")}
                    title={ctx.t("nextComment")}
                    icon={<ctx.ui.Icon name="chevron-right" />}
                    disabled={index() >= cards().length - 1}
                    onClick={() => select(cards()[index() + 1].commentID)}
                  />
                </div>
              </Show>
            </div>
            <strong>{card()?.label}</strong>
            <ReviewMeasurements {...facts()} />
            <Show when={target()?.target && target()?.target !== "element" && card()?.subtitle}>
              {(subject) => <p>{subject()}</p>}
            </Show>
          </div>
        </section>
        <Show when={card()?.commentID} keyed>
          {(id) => (
            <LineCommentEditor
              label={ctx.t("editNote")}
              value={edits[id] ?? card()?.comment ?? ""}
              submitDisabled={invalid()}
              rows={4}
              selection={
                <Button type="button" size="small" variant="ghost" aria-label={ctx.t("deleteComment")} onClick={remove}>
                  <ctx.ui.Icon name="trash" />
                  {ctx.t("common.delete")}
                </Button>
              }
              submitLabel={ctx.t("common.save")}
              onInput={(value) => edit(id, value)}
              onCancel={props.onClose}
              onSubmit={(value) => save(value, false)}
              alternateSubmit={{
                label: ctx.t(sendLabels[delivery() ?? "send"]),
                keys: [/(Mac|iPhone|iPad)/.test(navigator.platform) ? "⌘" : ctx.t("common.key.ctrl"), "⏎"],
                disabled: !delivery() || invalid(),
                onSubmit: (value) => save(value, true),
              }}
            />
          )}
        </Show>
      </DialogBody>
    </Dialog>
  )
}
