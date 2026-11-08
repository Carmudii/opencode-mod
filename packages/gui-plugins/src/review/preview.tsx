import { FilePreview } from "@opencode/plugin/gui/file"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import type { SessionReviewFocus } from "@opencode/session-ui/session-review"
import { createMemo, createSignal, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { usePlugin, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import type Review from "./index"

type PreviewProps = {
  screen: SessionScreen
  session: MountedSession
  path: string
  revision?: number
}

/** Keeps the existing diff mounted while a preview owns the visible area, including an unfinished comment. */
export function ReviewFileView(
  props: PreviewProps & {
    children: JSX.Element
    workspace?: boolean
    root?: string
    deleted?: boolean
    focusedComment?: SessionReviewFocus | null
  },
) {
  const ctx = usePlugin<typeof Review>()
  // A comment reveal keeps Code selected even after the diff acknowledges and clears its focus request.
  const focus = createMemo<SessionReviewFocus | undefined>((previous) => props.focusedComment ?? previous)

  const [selected, setSelected] = createSignal({
    visit: props.session.visit,
    directory: props.session.directory,
    preview: false,
    focus: focus(),
  })

  const reason = () => {
    if (!props.workspace) return ctx.t("view.historical")

    if (props.deleted) return ctx.t("view.deleted")

    if (!props.root || ctx.use(FilePreview)().status !== "active") return ctx.t("view.unavailable")

    return undefined
  }

  const preview = () => {
    const value = selected()

    return (
      value.preview &&
      value.visit === props.session.visit &&
      value.directory === props.session.directory &&
      value.focus === focus() &&
      !reason()
    )
  }

  return (
    <div class="review-file-view">
      <div class="review-file-view-toolbar">
        <SegmentedControl
          aria-label={ctx.t("view.mode")}
          value={preview() ? "preview" : "code"}
          onChange={(mode) =>
            setSelected({
              visit: props.session.visit,
              directory: props.session.directory,
              preview: mode === "preview",
              focus: focus(),
            })
          }
        >
          <SegmentedControlItem value="code">{ctx.t("view.code")}</SegmentedControlItem>
          <SegmentedControlItem value="preview" disabled={!!reason()} title={reason()}>
            {ctx.t("view.preview")}
          </SegmentedControlItem>
        </SegmentedControl>
        <Show when={reason()}>{(message) => <span class="text-12-regular text-text-weak">{message()}</span>}</Show>
      </div>
      <div class="review-code-view" hidden={preview()}>
        {props.children}
      </div>
      <Show when={preview() && props.root}>
        {(root) => (
          <WorkspaceFilePreview
            screen={props.screen}
            session={props.session}
            path={`${root().replace(/[/\\]+$/, "")}/${props.path}`}
            revision={props.revision}
          />
        )}
      </Show>
    </div>
  )
}

/** Shared by the main Review and the Git dialog, with explicit working-tree provenance. */
export function WorkspaceFilePreview(props: PreviewProps) {
  const ctx = usePlugin<typeof Review>()

  const view = () => {
    const live = ctx.use(FilePreview)()

    return live.status === "active" ? live.value : undefined
  }

  return (
    <div class="review-workspace-preview">
      <p class="px-4 py-2 text-12-regular text-text-weak">{ctx.t("view.workspace")}</p>
      <Show
        when={view()}
        fallback={
          <p class="px-4 py-3 text-text-weak" role="status">
            {ctx.t("view.unavailable")}
          </p>
        }
      >
        {(provider) => (
          <Dynamic
            component={provider().View}
            screen={props.screen}
            session={props.session}
            path={props.path}
            revision={props.revision}
          />
        )}
      </Show>
    </div>
  )
}
