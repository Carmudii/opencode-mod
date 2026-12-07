import { getDirectory, getFilename } from "@opencode/util/path"
import type { SelectedLineRange } from "@pierre/diffs"
import { DiffChanges } from "@opencode/ui/diff-changes"
import { FileIcon } from "@opencode/ui/file-icon"
import { useFileComponent } from "@opencode/ui/context/file"
import { useI18n } from "@opencode/ui/context/i18n"
import { mediaKindFromPath } from "../../pierre/media"
import { findDiffLineNumber, findElement, readShadowLineSelection } from "../../pierre/file-selection"
import { findDiffSide } from "../../pierre/diff-selection"
import { getViewerRoot } from "../../pierre/file-runtime"
import { previewSelectedLines } from "../../pierre/selection-bridge"
import type { FileDiffInfo } from "@opencode/client/promise"
import type { PresentationFileContent, PresentationFileDiff } from "../../file-presentation"
import { children, createEffect, createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { normalize, text, type ViewDiff } from "../../components/session-diff"
import type {
  SessionReviewComment,
  SessionReviewCommentActions,
  SessionReviewCommentDelete,
  SessionReviewCommentUpdate,
  SessionReviewDiffStyle,
  SessionReviewFocus,
  SessionReviewLineComment,
} from "../../components/session-review"
import type { SessionReviewExpandMode } from "./session-review-v2"
import { createLineCommentControllerV2, type LineCommentSendAction } from "./line-comment-annotations-v2"
import { createLocalLineCommentMachine } from "../../components/line-comment-annotations"
import type { LineCommentMode } from "../../components/line-comment-machine"
import { createReviewFocusDriver } from "../../components/review-focus-driver"
import { shouldVirtualizeReviewDiff } from "./session-review-file-preview-v2-virtualize"
import { LineCommentMenu } from "@opencode/ui/line-comment"
import "./session-review-v2.css"

type ReviewDiff = (PresentationFileDiff & { file: string }) | FileDiffInfo

export type SessionReviewFileViewState = {
  scrollTop?: number
  scrollLeft?: number
  draftAnchor?: { range: SelectedLineRange; line: number; side: "additions" | "deletions" }
  draft?: Extract<LineCommentMode, { status: "drafting" | "editing" }>
}

export type SessionReviewFilePreviewV2Props = {
  /** Window-local state owned by this mounted session and file. */
  viewState?: SessionReviewFileViewState
  selectionAction?: (range: { start: number; end: number; matches: (contents: string) => boolean }) => JSX.Element
  file: string
  diff: ReviewDiff
  diffStyle: SessionReviewDiffStyle
  expandMode?: SessionReviewExpandMode
  readFile?: (path: string) => Promise<PresentationFileContent | undefined>
  onLineComment?: (comment: SessionReviewLineComment) => void
  onLineCommentUpdate?: (comment: SessionReviewCommentUpdate) => void
  onLineCommentDelete?: (comment: SessionReviewCommentDelete) => void
  lineCommentActions?: SessionReviewCommentActions
  lineCommentSend?: LineCommentSendAction
  comments?: SessionReviewComment[]
  focusedComment?: SessionReviewFocus | null
  onFocusedCommentChange?: (focus: SessionReviewFocus | null) => void
  /** Shown in place of the diff, under the file's header, while the full diff loads or after it failed to load. */
  placeholder?: JSX.Element
}

function statusLabel(status: ViewDiff["status"]) {
  if (status === "added") return "A"

  if (status === "deleted") return "D"

  return "M"
}

function statusType(status: ViewDiff["status"]) {
  if (status === "added") return "added"

  if (status === "deleted") return "deleted"

  return "modified"
}

function selectionSide(range: SelectedLineRange) {
  return range.endSide ?? range.side ?? "additions"
}

function selectionPreview(diff: ViewDiff, range: SelectedLineRange) {
  const side = selectionSide(range)
  const contents = text(diff, side)

  if (contents.length === 0) return undefined

  return previewSelectedLines(contents, range)
}

export function SessionReviewFilePreviewV2(props: SessionReviewFilePreviewV2Props) {
  const i18n = useI18n()
  const fileComponent = useFileComponent()
  let scrollRef: HTMLDivElement | undefined
  const [commentInput, setCommentInput] = createSignal<HTMLTextAreaElement>()

  createEffect(() => {
    const input = commentInput()
    const port = scrollRef
    const field = input?.parentElement

    if (!input || !field || !port) return

    // Let the textarea scroll its caret within the visible rows. The margins reserve the rest of
    // its normal height so clipping the editor never moves the surrounding diff or its buttons.
    const fit = () => {
      const top = field.getBoundingClientRect().top
      const start = port.getBoundingClientRect().top + port.clientTop
      const line = parseFloat(getComputedStyle(input).lineHeight)
      const height = line * input.rows
      const above = Math.min(Math.max(start - top, 0), height - line)
      const below = Math.min(Math.max(top + height - start - port.clientHeight, 0), height - line - above)

      input.style.maxHeight = above || below ? `${height - above - below}px` : ""
      input.style.marginBlock = above || below ? `${above}px ${below}px` : ""
    }

    const sizes = new ResizeObserver(fit)
    sizes.observe(port)
    sizes.observe(field)
    port.addEventListener("scroll", fit)
    fit()
    onCleanup(() => {
      sizes.disconnect()
      port.removeEventListener("scroll", fit)
      input.style.removeProperty("max-height")
      input.style.removeProperty("margin-block")
    })
  })

  const view = createMemo(() => ({
    ...normalize(props.diff),
    preloaded: "preloaded" in props.diff ? props.diff.preloaded : undefined,
  }))

  const diffCanRender = createMemo(() => view().additions !== 0 || view().deletions !== 0)
  const mediaKind = createMemo(() => mediaKindFromPath(props.file))
  const comments = createMemo(() => (props.comments ?? []).filter((comment) => comment.file === props.file))
  const commentedLines = createMemo(() => comments().map((comment) => comment.selection))
  const lineCommentsEnabled = () => props.onLineComment != null

  const state = props.viewState
  const initialDraft = state?.draft
  const machine = createLocalLineCommentMachine(initialDraft)
  let restoreScroll = !!(state?.scrollTop || state?.scrollLeft)
  let sizes: ResizeObserver | undefined
  let childrenChanged: MutationObserver | undefined

  function rememberScroll() {
    if (!state || !scrollRef?.clientHeight || restoreScroll) return
    state.scrollTop = scrollRef.scrollTop
    state.scrollLeft = scrollRef.scrollLeft
  }

  function finishRestore() {
    restoreScroll = false
    sizes?.disconnect()
    childrenChanged?.disconnect()
  }

  function takeScrollControl() {
    cancelDraftReveal()

    if (!restoreScroll) return
    finishRestore()
    rememberScroll()
  }

  function restorePosition() {
    if (!restoreScroll || !state || !scrollRef?.clientHeight) return
    scrollRef.scrollTop = state.scrollTop ?? 0
    scrollRef.scrollLeft = state.scrollLeft ?? 0

    if (
      Math.abs(scrollRef.scrollTop - (state.scrollTop ?? 0)) <= 1 &&
      Math.abs(scrollRef.scrollLeft - (state.scrollLeft ?? 0)) <= 1
    )
      finishRestore()
  }

  createEffect(() => {
    const root = scrollRef

    if (!restoreScroll || !root) return
    // Rows can acquire their layout before the diff announces its completed draw.
    sizes = new ResizeObserver(restorePosition)

    const observeContent = () => {
      sizes?.disconnect()
      sizes?.observe(root)

      for (const child of root.children) sizes?.observe(child)
      restorePosition()
    }

    childrenChanged = new MutationObserver(observeContent)
    childrenChanged.observe(root, { childList: true })
    observeContent()
    onCleanup(finishRestore)
  })

  const [draftAnchor, setDraftAnchor] = createSignal(state?.draftAnchor)
  createEffect(() => {
    if (!state) return
    const mode = machine.mode()
    const anchor = draftAnchor()

    state.draft = mode.status === "editing" || mode.status === "drafting" ? mode : undefined
    state.draftAnchor = mode.status === "drafting" && anchor?.range === mode.range ? anchor : undefined
  })

  let revealFrame: number | undefined

  function cancelDraftReveal() {
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame)
    revealFrame = undefined
  }

  onCleanup(cancelDraftReveal)

  const revealDraft = (range: SelectedLineRange) => {
    const port = scrollRef

    if (!port) return

    const initialScroll = port.scrollTop
    const initiatingControl = document.activeElement
    const root = getViewerRoot(port)
    const bounds = port.getBoundingClientRect()

    const visible = (line: number, side: "additions" | "deletions") =>
      Array.from(root?.querySelectorAll<HTMLElement>(`[data-line="${line}"], [data-alt-line="${line}"]`) ?? []).some(
        (row) => {
          const box = row.getBoundingClientRect()

          return findDiffSide(row) === side && box.top < bounds.bottom && box.bottom > bounds.top
        },
      )

    // A backward selection can leave the usual annotation line outside the rendered window.
    const startSide = range.side ?? "additions"
    const endSide = selectionSide(range)
    const atStart = range.start !== range.end && !visible(range.end, endSide) && visible(range.start, startSide)
    const line = atStart ? range.start : range.end
    const side = atStart ? startSide : endSide
    const anchor = line !== Math.max(range.start, range.end) || side !== endSide ? { range, line, side } : undefined
    setDraftAnchor(anchor)

    cancelDraftReveal()
    revealFrame = requestAnimationFrame(() => {
      revealFrame = undefined
      const mode = machine.mode()

      if (mode.status !== "drafting" || mode.range !== range || !port.clientHeight || port.closest("[inert]")) return

      const input = port.querySelector<HTMLTextAreaElement>('textarea[data-slot="line-comment-v2-textarea"]')
      const field = input?.parentElement

      if (!input || !field) return
      const active = document.activeElement

      if (active !== initiatingControl && active !== document.body && active !== input) return

      input.focus({ preventScroll: true })
      // Pierre can compensate for the old annotation disappearing above the viewport.
      // Keep the reader's original offset whenever the whole editable field fits there.
      const box = field.getBoundingClientRect()
      const top = box.top - port.getBoundingClientRect().top - port.clientTop + port.scrollTop
      const target = Math.min(top, Math.max(initialScroll, top + box.height - port.clientHeight))

      if (target !== port.scrollTop) port.scrollTop = target
    })
  }

  const commentsUi = createLineCommentControllerV2<SessionReviewComment>({
    machine,
    autofocus: () => machine.mode() !== initialDraft,
    onDraftOpened: revealDraft,
    comments,
    label: i18n.t("ui.lineComment.submit"),
    draftKey: () => props.file,
    getSide: selectionSide,
    onSubmit: ({ comment, selection, send }) => {
      if (!send) scrollRef?.focus({ preventScroll: true })
      props.onLineComment?.({
        file: props.file,
        selection,
        comment,
        preview: selectionPreview(view(), selection),
        send,
      })
    },
    onUpdate: ({ id, comment, selection, send }) => {
      if (!send) scrollRef?.focus({ preventScroll: true })
      props.onLineCommentUpdate?.({
        id,
        file: props.file,
        selection,
        comment,
        preview: selectionPreview(view(), selection),
        send,
      })
    },
    send: () => props.lineCommentSend,
    onDelete: (comment) => {
      props.onLineCommentDelete?.({
        id: comment.id,
        file: props.file,
      })
    },
    editSubmitLabel: props.lineCommentActions?.saveLabel,
    renderCommentActions: props.lineCommentActions
      ? (comment, controls) => (
          <LineCommentMenu labels={props.lineCommentActions!} onEdit={controls.edit} onDelete={controls.remove} />
        )
      : undefined,
  })

  const annotations = createMemo(() => {
    const items = commentsUi.annotations()
    const anchor = draftAnchor()

    if (!anchor) return items

    return items.map((item) =>
      item.metadata.kind === "draft" && item.metadata.range === anchor.range
        ? { ...item, lineNumber: anchor.line, side: anchor.side }
        : item,
    )
  })

  const focus = createReviewFocusDriver({
    focusedComment: () => props.focusedComment,
    // A focus on another file has no comment here; settle it so it cannot hijack a later diff refresh.
    isAvailable: (target) => target.file === props.file && (diffCanRender() || !!mediaKind()),
    root: () => scrollRef,
    findComment: (_, commentId) => {
      const anchor = scrollRef?.querySelector(`[data-comment-id="${CSS.escape(commentId)}"]`)

      return anchor instanceof HTMLElement ? anchor : undefined
    },
    scrollTo: (target) => {
      finishRestore()
      target.scrollIntoView({ block: "center" })
    },
    onOpenComment: (_, commentId) => {
      const comment = comments().find((item) => item.id === commentId)

      if (comment) commentsUi.focusComment(comment.id, comment.selection)
    },
    onAcknowledge: () => props.onFocusedCommentChange?.(null),
  })

  const expandUnchanged = () => props.expandMode === "expand"
  const placeholder = children(() => props.placeholder)

  const [selectedView, setSelectedView] = createSignal<ViewDiff>()
  const [native, setNative] = createSignal<{ view: ViewDiff; range: SelectedLineRange }>()
  createEffect(() => {
    if (!props.selectionAction) return

    function sample() {
      const root = getViewerRoot(scrollRef)

      const selected =
        root &&
        readShadowLineSelection({
          root,
          lineForNode: findDiffLineNumber,
          sideForNode(node) {
            const element = findElement(node)

            return element && findDiffSide(element)
          },
        })

      setNative(selected ? { view: view(), range: selected.range } : undefined)
    }

    document.addEventListener("selectionchange", sample)
    onCleanup(() => document.removeEventListener("selectionchange", sample))
  })

  const sourceRange = createMemo(() => {
    if (!props.selectionAction || view().status === "deleted") return
    const snapshot = native()

    const range = snapshot
      ? snapshot.view === view()
        ? snapshot.range
        : undefined
      : selectedView() === view()
        ? commentsUi.selected()
        : undefined

    if (!range || range.side !== "additions" || (range.endSide && range.endSide !== "additions")) return
    const start = Math.min(range.start, range.end)
    const end = Math.max(range.start, range.end)
    const diff = view().fileDiff
    const hunk = diff.hunks.find((h) => start >= h.additionStart && end < h.additionStart + h.additionCount)

    if (!hunk) return
    // A unified drag may cross deleted rows even when both endpoints are on the new side.

    if (
      props.diffStyle === "unified" &&
      hunk.hunkContent.some((block) => {
        const boundary = hunk.additionStart + block.additionLineIndex - hunk.additionLineIndex

        return block.type === "change" && block.deletions > 0 && start < boundary && boundary <= end
      })
    )
      return

    return {
      start,
      end,
      matches(contents: string) {
        if (!diff.isPartial) return contents === diff.additionLines.join("")
        const lines = contents.match(/[^\n]*\n|[^\n]+$/g) ?? []

        return diff.hunks.every((h) => {
          const expected = diff.additionLines.slice(h.additionLineIndex, h.additionLineIndex + h.additionCount)

          return (
            expected.length === h.additionCount && expected.every((line, i) => line === lines[h.additionStart - 1 + i])
          )
        })
      },
    }
  })

  const diffViewer = () => (
    <Dynamic
      component={fileComponent}
      mode="diff"
      fileDiff={view().fileDiff}
      preloadedDiff={view().preloaded}
      diffStyle={props.diffStyle}
      expandUnchanged={expandUnchanged() && !view().fileDiff.isPartial}
      virtualize={shouldVirtualizeReviewDiff({
        additionLines: view().fileDiff.additionLines.length,
        deletionLines: view().fileDiff.deletionLines.length,
      })}
      hunkSeparators={view().fileDiff.isPartial ? "simple" : "line-info-basic"}
      onRendered={() => {
        restorePosition()
        focus.poke()
      }}
      enableLineSelection={lineCommentsEnabled()}
      enableGutterUtility={lineCommentsEnabled()}
      onLineSelected={(range: SelectedLineRange | null) => {
        if (!lineCommentsEnabled()) return

        if (props.selectionAction) setSelectedView(range ? view() : undefined)
        commentsUi.onLineSelected(range)
      }}
      onLineSelectionEnd={(range: SelectedLineRange | null) => {
        if (!lineCommentsEnabled()) return

        if (props.selectionAction) setSelectedView(range ? view() : undefined)
        commentsUi.onLineSelectionEnd(range)
      }}
      annotations={annotations()}
      renderAnnotation={commentsUi.renderAnnotation}
      renderGutterUtility={lineCommentsEnabled() ? commentsUi.renderGutterUtility : undefined}
      onCommentSelection={lineCommentsEnabled() ? commentsUi.commentSelection() : undefined}
      selectedLines={commentsUi.selected()}
      commentedLines={commentedLines()}
      media={{
        mode: "auto",
        path: props.file,
        deleted: view().status === "deleted",
        readFile: view().status === "deleted" ? undefined : props.readFile,
      }}
    />
  )

  return (
    <>
      <div data-slot="session-review-v2-file-header">
        <div data-slot="session-review-v2-file-title">
          <div data-slot="session-review-v2-file-status" data-type={statusType(view().status)}>
            {statusLabel(view().status)}
          </div>
          <FileIcon node={{ path: props.file, type: "file" }} />
          <span data-slot="session-review-v2-file-name">{getFilename(props.file)}</span>
          <Show when={props.file.includes("/")}>
            <span data-slot="session-review-v2-file-path">{getDirectory(props.file)}</span>
          </Show>
        </div>
        <div data-slot="session-review-v2-file-diff" data-selection-action={props.selectionAction ? "" : undefined}>
          <Show when={sourceRange()} keyed>
            {(range) => props.selectionAction?.(range)}
          </Show>
          <DiffChanges changes={view()} />
        </div>
      </div>
      <div
        ref={(el) => {
          scrollRef = el
        }}
        data-slot="session-review-v2-diff-scroll"
        onFocusIn={(event) => {
          const input = event.target

          if (input instanceof HTMLTextAreaElement && input.dataset.slot === "line-comment-v2-textarea")
            setCommentInput(input)
        }}
        onFocusOut={() => setCommentInput(undefined)}
        onScroll={rememberScroll}
        onWheel={takeScrollControl}
        onPointerDown={takeScrollControl}
        onKeyDown={(event) => {
          if (
            ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "].includes(
              event.key,
            )
          )
            takeScrollControl()
        }}
        data-owns-typing
        tabIndex={0}
      >
        <Show
          when={placeholder()}
          fallback={
            <Show
              when={diffCanRender() || mediaKind()}
              fallback={
                <div data-slot="session-review-v2-empty">
                  <span class="text-12-regular text-text-weak">{i18n.t("ui.fileMedia.binary.title")}</span>
                </div>
              }
            >
              {diffViewer()}
            </Show>
          }
        >
          <div data-slot="session-review-v2-empty">{placeholder()}</div>
        </Show>
      </div>
    </>
  )
}
