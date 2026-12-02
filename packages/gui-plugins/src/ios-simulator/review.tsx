import { createMemo, createSignal, For, Show, onCleanup, type JSX } from "solid-js"
import { createKeyed, createLatest, usePlugin, type ComposerNote, type PanelProps } from "@opencode/plugin/gui"
import { Option, Predicate, Schema } from "effect"
import { relocateLayer, type SceneCapture } from "./debugger-scene"
import { ReviewPopup, type CommentAnchor } from "./review-popup"
import { InspectorDetails } from "./inspector-details"
import { SourceCandidates } from "./source-candidates"
import { resolveSourceRange } from "./source-navigation"
import { ReviewSource, type LocalReviewComment } from "./index"
import { IosReview } from "@opencode/schema/ios-review"
import { Button } from "@opencode/ui/button"
import { Badge } from "@opencode/ui/badge"
import { Checkbox } from "@opencode/ui/checkbox"
import { TextInput } from "@opencode/ui/text-input"
import { LineComment, LineCommentMenu } from "@opencode/ui/line-comment"
import { uuid } from "@opencode/util/uuid"
import { FileSource } from "../file/contract"
import { AnnotationEditor } from "./annotation"
import { MappedPreview, type PreviewField } from "./preview"
import type { LayoutState } from "./layout-overlay"
import {
  comparisonName,
  comparisonMeasurements,
  comparisonPeers,
  elementLocator,
  matchingReviewElement,
  properties,
  thumbnail,
  referenceThumbnail,
  optionalEvidence,
  type Snapshot,
  type Component,
} from "./review-evidence"
import type Simulator from "./index"
import type { ExperimentalIosSimulatorSourceMapOutput } from "@opencode/client/promise"

type MappedSource = typeof ReviewSource.Type

type ContextFields = Readonly<
  Record<string, string | number | boolean | null | undefined | Readonly<Record<string, number>>>
>

// Keep the selected field first when a large SDK export exceeds the comment budget.
function contextFields(fields: ContextFields, selected?: string) {
  const entries = Object.entries(fields).sort(([a], [b]) => Number(b === selected) - Number(a === selected))
  let remaining = 2048

  return Object.fromEntries(
    entries.flatMap(([key, value]) => {
      const compact = Predicate.isString(value) ? value.slice(0, 256) : value
      const cost = JSON.stringify([key, compact]).length

      if (cost > remaining) return []
      remaining -= cost

      return [[key, compact]]
    }),
  )
}

function readable(key: string) {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2")

  return words.charAt(0).toUpperCase() + words.slice(1)
}

function reviewTargetLabel(target = "element", before?: string) {
  const comparison = comparisonName(target)

  if (comparison) return comparison + (before === undefined ? "" : " · " + before + " pt")

  if (target.startsWith("constraint-note:")) return "Layout constraint"

  if (target.startsWith("constraint:")) {
    const parts = target.slice("constraint:".length).split(":")
    const field = parts.length > 1 ? parts.pop() : "constant"
    const name = readable(parts.join(":").split(".").pop() || "Constraint")

    if (field === "constant") return before === undefined ? name : name + " · " + before + " pt"

    return name + " · " + (field === "isActive" ? "Active" : readable(field ?? "constant"))
  }

  return readable(target.replace(/^property:/, "").replace(/^modifier:/, "Modifier · "))
}

const serialize = (item: LocalReviewComment): IosReview.Draft => ({
  id: item.id,
  udid: item.udid,
  identifier: item.identifier,
  title: item.title,
  target: item.target ?? "element",
  note: [item.note, ...(item.requirements ?? []).map((r) => `[${r.met ? "x" : " "}] ${r.text}`), ...item.replies].join(
    "\n",
  ),
  ...(item.properties && { properties: item.properties.slice(0, item.properties.startsWith("{") ? 32768 : 1024) }),
  ...(item.peer && { peer: item.peer }),
  ...(item.bundleId && { bundleId: item.bundleId }),
  ...(item.buildId && { buildId: item.buildId }),
  ...(item.runtimeSessionId && { runtimeSessionId: item.runtimeSessionId }),
  ...(item.viewHierarchy && { viewHierarchy: item.viewHierarchy }),
  ...(item.before !== undefined && { before: item.before }),
  ...(item.includeSource &&
    item.source && { mapping: JSON.stringify({ ...item.source, provenance: "client-submitted source suggestion" }) }),
  ...(item.expected && { expected: item.expected }),
  ...(item.capturedAt && { capturedAt: item.capturedAt }),
  ...(item.screen && { screen: item.screen }),
  ...(item.targetPath && { accessibilityPath: { kind: item.hierarchyKind ?? "full", path: item.targetPath } }),
  ...(item.matchPath && { path: item.matchPath }),
})

function reviewNote(origin: string, item: LocalReviewComment): ComposerNote {
  const { note, ...context } = serialize(item)
  const target = item.target && item.target !== "element" ? " · " + reviewTargetLabel(item.target) : ""

  return {
    type: "note",
    origin,
    commentID: item.id,
    href: item.id,
    label: item.title,
    subtitle: "iOS Simulator · " + item.title + target,
    icon: "monitor",
    subject: IosReview.composerSubject(context),
    comment: note,
  }
}

function SourceRange(props: PanelProps & { source: MappedSource; suggestion?: boolean }) {
  const ctx = usePlugin<typeof Simulator>()
  const files = ctx.use(FileSource)
  const [error, fail] = createSignal("")

  const [checking, setChecking] = createSignal(false)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  let last: { path: string; start: number; end: number } | undefined

  async function jump() {
    const provider = files()

    if (checking() || provider.status !== "active") return
    const source = props.source
    const file = props.screen.file
    const path = file.resolve(source.file)

    if (!path || file.absolute(path) || path.split(/[\\/]/).includes("..")) {
      fail(ctx.t("outside"))

      return
    }

    setChecking(true)
    fail("")

    try {
      const bytes = await props.session.server.client.file.read(
        { path, location: { directory: file.root } },
        { signal: lifetime.signal },
      )

      const contents = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
      const range = await resolveSourceRange(source, contents)

      if (lifetime.signal.aborted || props.source !== source) return

      const displayed = () => {
        const cached = file.get(path)?.content

        return cached?.type === "text" && cached.content.replace(/^\uFEFF/, "") === contents.replace(/^\uFEFF/, "")
      }

      if (!displayed()) await file.sync(path, { force: true, silent: true })

      if (lifetime.signal.aborted || props.source !== source) return

      if (!displayed()) throw new Error("The workspace file changed during navigation. Re-inspect the component.")

      if (!ctx.links.open({ href: `${path}#L${range.start}-L${range.end}`, base: "", session: props.session }))
        throw new Error("Could not open the declaration in the workspace.")
      last = { path, ...range }
    } catch (cause) {
      if (lifetime.signal.aborted || props.source !== source) return
      const selection = file.selection.get(path)

      if (
        selection &&
        ((selection.start === source.startLine && selection.end === source.endLine) ||
          (last?.path === path && selection.start === last.start && selection.end === last.end))
      )
        file.selection.set(path, null)
      fail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (!lifetime.signal.aborted) setChecking(false)
    }
  }

  return (
    <>
      <Button size="small" disabled={checking() || files().status !== "active"} onClick={() => void jump()}>
        {props.source.file}:{props.source.startLine}–{props.source.endLine} (
        {props.suggestion ? "submitted source suggestion" : props.source.confidence})
      </Button>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </>
  )
}

export type ReviewPreviewProps = Pick<PanelProps, "session"> & {
  udid: string
  bundleId: string
  identifier: string
  match: ExperimentalIosSimulatorSourceMapOutput["matches"][number]
}

export function ReviewTarget(
  props: PanelProps &
    (
      | { element: Component; viewHierarchy?: IosReview.ViewHierarchy }
      | { element?: undefined; viewHierarchy: Extract<IosReview.ViewHierarchy, { kind: "sdk" }> }
    ) & {
      onLayout?: (value: LayoutState | undefined) => void
      renderPreview?: (selection: ReviewPreviewProps) => JSX.Element
      pending: readonly IosReview.Draft[]
      commentAt?: CommentAnchor
      commentPreview?: string
      commentPending?: boolean
      commentError?: string
      foregroundBundleId?: string
      onCommentClose?: () => void
      onCommentOpenChange?: (open: boolean) => void
      initialBundleId?: string
      capturedAt?: string
      isolatedTexture?: string
      shot: Snapshot
      udid: string
      identifier: string
      title: string
    },
) {
  const ctx = usePlugin<typeof Simulator>()

  const native = () => {
    const view = props.viewHierarchy

    return view?.kind === "sdk" ? view : undefined
  }

  const preferences = () => ctx.stores.bundles(props.session)
  const savedBundle = createMemo(() => preferences().value?.[props.udid] ?? props.initialBundleId ?? "")
  const [editedBundle, setBundle] = createSignal<string>()
  const bundle = () => native()?.bundleId ?? editedBundle() ?? savedBundle()
  const [manual, lookup] = createSignal<{ bundleId: string; capture?: "fresh" }>()

  const query = () => {
    if (
      props.commentPending ||
      props.commentError ||
      (props.foregroundBundleId && bundle() !== props.foregroundBundleId)
    )
      return
    const view = native()

    if (view) return { bundleId: view.bundleId, ...IosReview.nativeSelector(view), capture: "fresh" as const }

    return props.identifier
      ? editedBundle() === undefined
        ? savedBundle()
          ? { bundleId: savedBundle() }
          : undefined
        : manual()
      : undefined
  }

  const [candidate, choose] = createSignal<number>()
  const [guides, setGuides] = createSignal(false)
  const [target, selectTarget] = createSignal("element")
  const [criterion, setCriterion] = createSignal("none")
  const [goal, setGoal] = createSignal("")
  const [tolerance, setTolerance] = createSignal("")
  const [sourceOverride, setIncludeSource] = createSignal<boolean>()
  const [note, write] = createSignal("")
  const [error, fail] = createSignal("")
  const [saving, save] = createSignal(false)

  const [peerID, selectPeer] = createSignal("")
  const peers = createMemo(() => (native() ? [] : comparisonPeers(props.shot.elements, props.identifier)))
  const peer = () => peers().find((element) => element.identifier === peerID())

  const measurements = () => {
    const element = peer()

    return element && props.element ? comparisonMeasurements(props.element, element) : []
  }

  const result = createLatest(
    () => {
      const choice = query()

      return choice
        ? { identifier: props.identifier, ...choice, udid: props.udid, sessionID: props.session.id }
        : undefined
    },
    async (input, signal) => {
      const store = preferences()
      const result = await props.session.server.client.experimental.iosSimulator.sourceMap(input, { signal })

      if (!signal.aborted && !("nativeInstanceId" in input) && store.value?.[input.udid] !== input.bundleId)
        await store.update((values) => {
          values[input.udid] = input.bundleId
        })

      return { data: result, mode: "capture" in input && input.capture === "fresh" ? "fresh" : "saved" }
    },
  )

  const mapping = () => {
    const data = result.latest?.data

    if (!data || query()?.bundleId !== bundle().trim() || result.loading || result.error) return
    const view = native()

    return !view || IosReview.matchesNativeView(view, data) ? data : undefined
  }

  const matches = () => mapping()?.matches ?? []
  const match = () => (matches().length === 1 ? matches()[0] : matches()[candidate() ?? -1])

  const values = (view = native()) => ({
    ...(!view && props.element && properties(props.element)),
    ...(!view && match()?.frame),
    ...match()?.appearance,
    ...match()?.properties,
    ...(view && {
      identifier: props.identifier,
      ...view.frame,
      className: view.className,
      isHidden: view.hidden,
      effectivelyHidden: view.effectivelyHidden,
      alpha: view.alpha,
      clipsToBounds: view.clipsToBounds,
      zPosition: view.zPosition,
      windowLevel: view.windowLevel,
    }),
  })

  const layoutKeys = ["x", "y", "width", "height"]
  const appearanceKeys = () => Object.keys(match()?.appearance ?? {})

  const fieldTargets = () =>
    (match()?.constraintDetails ?? [])
      .filter((edge) => !!edge.identifier)
      .flatMap((edge) =>
        (["constant", "priority", "isActive"] as const).map((field) => ({
          key: "constraint:" + (edge.identifier || edge.id) + ":" + field,
          value: edge[field],
          edgeId: edge.id,
          label: {
            constant: readable(edge.firstAttribute) + " · " + edge.constant + " pt",
            priority: readable(edge.firstAttribute) + " priority · " + edge.priority,
            isActive: readable(edge.firstAttribute) + " · " + (edge.isActive ? "Active" : "Inactive"),
          }[field],
          identifier: edge.identifier,
        })),
      )

  createKeyed(
    () => {
      const selected = match()
      const constraint = fieldTargets().find((item) => item.key === target())?.edgeId

      if (!selected || (!guides() && !constraint)) return

      return { match: selected, guides: guides(), ...(constraint && { constraint }) } satisfies LayoutState
    },
    (layout) => {
      props.onLayout?.(layout)
      onCleanup(() => props.onLayout?.(undefined))
    },
  )

  const modifiers = () =>
    Array.from(
      new Set([
        ...Object.keys(match()?.properties ?? {}).filter((key) => key.startsWith("modifier:")),
        ...(match()?.bindings ?? []).filter((b) => b.kind === "modifier").map((b) => "modifier:" + b.name),
      ]),
    )

  const [sourceIndex, setSourceIndex] = createSignal<number>()

  const sources = () => {
    const key = target()
    const node = match()

    if (!node) return []

    const relevant =
      node.bindings?.filter((binding) => {
        if (key === "element") return binding.kind === "creation"

        if (key === binding.kind + ":" + binding.name) return true
        const edge = node.constraintDetails?.find((edge) => binding.targetId === edge.id)

        return (
          binding.kind === "constraint" && edge?.identifier && key.startsWith("constraint:" + edge.identifier + ":")
        )
      }) ?? []

    if (!relevant.length)
      return !native() && node.source
        ? [{ ...node.source, confidence: "heuristic" as const, evidenceKind: "identifier" as const }]
        : []

    return relevant.flatMap(bindingSource)
  }

  type Binding = NonNullable<ReviewPreviewProps["match"]["bindings"]>[number]

  function bindingSource(binding: Binding) {
    const site = binding.source

    if (binding.verification === "unverified" || !site) return []

    const evidence = {
      file: site.file,
      startLine: site.startLine,
      endLine: site.endLine,
      confidence: site.confidence,
      startColumn: site.startColumn,
      endColumn: site.endColumn,
      sha256: site.sha256,
      fingerprint: binding.fingerprint,
      origin: site.origin,
      evidenceKind: site.evidenceKind,
      snippet: site.snippet?.slice(0, 2048),
      snippetTruncated: (site.snippet?.length ?? 0) > 2048,
      repositoryPath: site.repositoryPath,
      gitHead: site.gitHead,
      buildGitRevision: site.buildGitRevision,
      buildId: binding.buildId,
    }

    const candidate = Object.fromEntries(Object.entries(evidence).filter(([, value]) => value !== undefined))

    return Option.toArray(Schema.decodeUnknownOption(ReviewSource)(candidate))
  }

  const references = () =>
    (match()?.bindings ?? []).flatMap((binding) =>
      bindingSource(binding).map((source) => ({ kind: binding.kind, name: binding.name, source })),
    )

  const [anchor, setAnchor] = createSignal<CommentAnchor>()
  let opened: { view: ReturnType<typeof IosReview.selectedView>; texture?: string } | undefined
  let section!: HTMLElement
  onCleanup(() => setAnchor(undefined))
  createKeyed(
    () => !!anchor(),
    () => {
      props.onCommentOpenChange?.(true)
      onCleanup(() => props.onCommentOpenChange?.(false))
    },
  )

  function closeComment() {
    const trigger = anchor()?.trigger
    opened = undefined
    setAnchor(undefined)
    write("")
    fail("")
    props.onCommentClose?.()

    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  function openAt(point: CommentAnchor) {
    const view = props.viewHierarchy
    opened = view && {
      view: IosReview.selectedView(view),
      texture: view.kind === "sdk" ? props.isolatedTexture : undefined,
    }
    setAnchor(point)
  }

  function startComment(key: string, trigger?: HTMLElement) {
    if (saving()) return
    const active = document.activeElement
    const button = trigger ?? (active instanceof HTMLElement && section.contains(active) ? active : section)
    const rect = button.getBoundingClientRect()
    changeTarget(key)
    fail("")
    openAt({ x: rect.left, y: rect.bottom, trigger: button })
  }

  createKeyed(
    () => props.commentAt,
    (point) => {
      changeTarget("element")
      fail("")
      openAt(point)
      onCleanup(() => {
        if (anchor() === point) setAnchor(undefined)
      })
    },
  )

  const chosenSource = () => (sources().length === 1 ? sources()[0] : sources()[sourceIndex() ?? -1])

  const verifiedSource = () => {
    const source = chosenSource()

    return (
      source?.evidenceKind === "fingerprint" && (source.confidence === "exact" || source.confidence === "relocated")
    )
  }

  const includeSource = () => sourceOverride() ?? (matches().length === 1 && sources().length === 1 && verifiedSource())

  createKeyed(savedBundle, (id) => {
    if (native() || !id || manual()?.bundleId === id) return
    setBundle(undefined)
    lookup(undefined)
    choose(undefined)
    changeTarget("element")
  })

  function changeTarget(value: string) {
    selectTarget(value)
    setSourceIndex(undefined)
    setIncludeSource(undefined)
    const measurement = measurements().find((item) => item.target === value)
    setCriterion(measurement ? "number" : "none")
    setGoal(measurement ? String(measurement.value) : "")
    setTolerance("")
  }

  function reviewPreview(change: { targetId: string; field: PreviewField; value: number | boolean }) {
    const node = match()

    if (!node) return
    const edge = node.constraintDetails?.find((edge) => edge.id === change.targetId)

    if (edge && !edge.identifier) {
      fail("A stable constraint identifier is required to review this preview.")

      return
    }

    const key = edge ? "constraint:" + edge.identifier + ":" + change.field : "property:" + change.field

    if (!edge && node.instanceId !== change.targetId) return
    startComment(key)
    setCriterion(Predicate.isBoolean(change.value) ? "boolean" : "number")
    setGoal(String(change.value))

    if (!note().trim()) write("Apply the previewed " + change.field + " value.")
  }

  function requestMapping(capture?: "fresh") {
    const bundleId = bundle().trim()
    setBundle(bundleId)
    choose(undefined)
    changeTarget("element")
    lookup({ bundleId, ...(capture && { capture }) })
  }

  const ambiguous = () => matches().length > 1 && !match()

  const add = (sendNow: boolean) => {
    if (saving() || props.commentPending || props.commentError || !note().trim()) return

    if (!props.screen.composer.quotable()) {
      fail(ctx.t("chatDraftUnavailable"))

      return
    }

    if (ambiguous()) {
      fail("Choose a mapped component under Target and criteria.")

      return
    }

    if (result.loading && !native()) {
      fail("The SDK lookup is still running. Save again when it finishes.")

      return
    }

    if (sendNow && !props.screen.composer.delivery()) return
    const opening = anchor()
    const session = props.session
    save(true)
    fail("")

    try {
      const store = ctx.stores.review(session)
      const spatial = opened?.view
      const view = spatial?.kind === "sdk" ? spatial : undefined
      const picked = match()
      const focus = target()

      const measurement = measurements().find((item) => item.target === focus)
      const secondary = peer()

      const comparison =
        measurement && secondary
          ? {
              identifier: secondary.identifier,
              title: secondary.label || secondary.identifier,
              frame: { x: secondary.x, y: secondary.y, width: secondary.width, height: secondary.height },
            }
          : undefined

      if ((focus.startsWith("spacing:") || focus.startsWith("alignment:")) && !comparison)
        throw new Error("Select two uniquely identified elements in the current screenshot.")
      const fields = values(view)
      const source = chosenSource()
      let before = measurement ? String(measurement.value) : props.title.slice(0, 256)

      if (focus.startsWith("property:"))
        before = String(Object.entries(fields).find(([key]) => key === focus.slice(9))?.[1] ?? "Property absent")

      if (focus.startsWith("constraint:"))
        before = String(fieldTargets().find((t) => t.key === focus)?.value ?? focus.slice(11))

      if (focus.startsWith("constraint-note:")) before = focus.slice("constraint-note:".length)

      if (focus.startsWith("modifier:"))
        before = String(Object.entries(fields).find(([key]) => key === focus)?.[1] ?? "Unobserved")

      const mode = focus === "element" || focus.startsWith("constraint-note:") ? "none" : criterion()

      if (
        mode === "number" &&
        (!goal().trim() ||
          !Number.isFinite(Number(goal())) ||
          (tolerance() && (!Number.isFinite(Number(tolerance())) || Number(tolerance()) < 0)))
      )
        throw new Error("Enter a finite number and a nonnegative tolerance")

      let expected: IosReview.Draft["expected"]

      if (mode === "number")
        expected = { value: Number(goal()), ...(tolerance() && { tolerance: Number(tolerance()) }) }

      if (mode === "text") expected = { value: goal() }

      if (mode === "boolean") expected = { value: goal() === "true" }

      const snapshot = mapping()
      const sdkScreen = snapshot?.screen

      const element = props.element
      const locator = !view && element && props.shot.elements.includes(element) && elementLocator(props.shot, element)
      const edgeId = fieldTargets().find((entry) => entry.key === focus)?.edgeId
      const edge = picked?.constraintDetails?.find((entry) => entry.id === edgeId)
      const selectedKey = focus.replace(/^property:/, "")

      const context = JSON.stringify({
        ...(!view &&
          element && {
            ax: {
              identifier: element.identifier.slice(0, 256),
              label: element.label.slice(0, 256),
              role: element.role.slice(0, 128),
              ...(locator && {
                identifierCount: locator.identifierCount,
                ...(locator.application && { application: locator.application }),
                ...(element.label.length <= 256 &&
                  element.role.length <= 128 && { signatureCount: locator.signatureCount }),
              }),
              frame: { x: element.x, y: element.y, width: element.width, height: element.height },
              units: "pt",
              capturedAt: props.capturedAt,
              runtime: props.shot.runtime?.slice(0, 128),
              hierarchyKind: props.shot.hierarchyKind ?? "full",
              path: element.path?.slice(0, 64),
              attributes: contextFields(element.attributes ?? {}, selectedKey.replace(/^attributes\./, "")),
            },
          }),
        ...(picked && {
          sdk: {
            capture: result.latest?.mode,
            capturedAt: snapshot?.capturedAt,
            className: picked.className.slice(0, 256),
            instanceId: picked.instanceId?.slice(0, 256),
            ...((!view || view.frame) && { frame: picked.frame }),
            properties: contextFields({ ...picked.appearance, ...picked.properties }, selectedKey),
            ...(edge && { constraint: contextFields(edge) }),
          },
        }),
        ...(comparison && {
          peer: {
            identifier: comparison.identifier.slice(0, 256),
            frame: comparison.frame,
            source: "same AX snapshot",
          },
        }),
      })

      const record = {
        ...(expected && { expected }),
        includeSource: !!chosenSource() && includeSource(),
        ...((snapshot?.capturedAt || props.capturedAt) && { capturedAt: snapshot?.capturedAt || props.capturedAt }),
        ...(snapshot?.build?.id && { buildId: snapshot.build.id }),
        ...(snapshot?.runtimeSessionId && { runtimeSessionId: snapshot.runtimeSessionId }),
        screen: sdkScreen ?? { width: props.shot.width, height: props.shot.height },
        target: !view && !props.identifier && element?.role === "Region" && focus === "element" ? "region" : focus,
        ...(comparison && { peer: comparison }),
        bundleId: view?.bundleId ?? (props.identifier ? (props.foregroundBundleId ?? bundle().trim()) : ""),
        ...(spatial && { viewHierarchy: spatial }),
        ...(view
          ? {
              capturedAt: view.capturedAt,
              buildId: view.buildId,
              runtimeSessionId: view.runtimeSessionId,
              matchPath: view.path,
            }
          : {
              hierarchyKind: props.shot.hierarchyKind ?? "full",
              ...(element?.path && { targetPath: element.path }),
              ...(picked && { matchPath: picked.path }),
            }),
        ...(source && { source }),
        before,
        id: uuid(),
        udid: props.udid,
        identifier: props.identifier,
        title: props.title,
        properties: context,
        note: note().trim(),
        mapping: "",
        replies: [],
        status: "open" as const,
      } satisfies LocalReviewComment

      if (ctx.sessions.current()?.visit !== session.visit) return

      const picture = props.commentPreview
        ? Promise.resolve(props.commentPreview)
        : !view && element
          ? thumbnail(props.shot, element)
          : Promise.resolve(opened?.texture)
      props.screen.composer.attach(reviewNote(ctx.id, record))

      if (sendNow) props.screen.composer.send(record.id)

      if (anchor() === opening) closeComment()

      // The component image stays local. The composer owns the draft and its delivery.
      void picture
        .then((beforeImage) =>
          store.update((items) => {
            items.push({ ...record, ...(beforeImage && { beforeImage }) })
          }),
        )
        .catch((cause) => console.debug("[ios-simulator] Could not save review evidence", cause))
    } catch (cause) {
      if (anchor() === opening) fail(String(cause))
    } finally {
      save(false)
    }
  }

  function sameElement(row: IosReview.Draft, historical = false) {
    if (row.udid !== props.udid || (row.bundleId && bundle() && row.bundleId !== bundle())) return false
    const view = native()
    const recorded = row.viewHierarchy

    if (view || recorded?.kind === "sdk")
      return (
        !!view &&
        recorded?.kind === "sdk" &&
        view.bundleId === recorded.bundleId &&
        view.buildId === recorded.buildId &&
        view.runtimeSessionId === recorded.runtimeSessionId &&
        view.instanceId === recorded.instanceId &&
        view.path.join("/") === recorded.path.join("/")
      )

    if (props.element?.role === "Region") return row.target === "region" && row.title === props.title

    if (row.identifier !== props.identifier) return false

    const index = matchingReviewElement(props.shot, row, historical)

    return index !== undefined && props.shot.elements[index] === props.element
  }

  const matchPicker = () => (
    <Show when={matches().length > 1}>
      <label>
        {ctx.t("mappedComponent")}{" "}
        <select
          value={candidate() ?? ""}
          onChange={(e) => {
            choose(Number(e.currentTarget.value))
            changeTarget("element")
          }}
        >
          <option value="" disabled>
            {ctx.t("chooseMatch")}
          </option>
          <For each={matches()}>
            {(option, i) => (
              <option value={i()}>
                {option.className} · root/{option.path.join("/")} · {option.frame.width} × {option.frame.height} pt
              </option>
            )}
          </For>
        </select>
      </label>
    </Show>
  )

  return (
    <section ref={section} tabIndex={-1} class="flex flex-col gap-2">
      <Show when={props.identifier || native()}>
        <Show when={!native()}>
          <details class="grid gap-2">
            <summary>{savedBundle() ? "App · " + savedBundle() : "Choose instrumented app"}</summary>
            <label>
              {ctx.t("reviewBundle")}
              <TextInput
                value={bundle()}
                onInput={(e) => {
                  setBundle(e.currentTarget.value)
                  choose(undefined)
                  changeTarget("element")
                  lookup(undefined)
                }}
              />
            </label>
            <div class="sim-sdk-actions">
              <Button
                size="small"
                disabled={!bundle().trim() || result.loading}
                title="Look up the saved SDK capture"
                onClick={() => requestMapping()}
              >
                {ctx.t("lookup")} · Saved SDK capture
              </Button>
              <Button
                size="small"
                disabled={!bundle().trim() || result.loading}
                onClick={() => requestMapping("fresh")}
              >
                Request fresh SDK capture
              </Button>
            </div>
          </details>
        </Show>
        <Show when={result.error && query()?.bundleId === bundle().trim()}>
          <p role="alert">{String(result.error)}</p>
        </Show>
        <Show when={mapping()}>
          {(data) => (
            <>
              <p>
                {result.latest?.mode === "fresh" ? "Fresh SDK capture" : "Saved SDK capture"} ·{" "}
                <time dateTime={data().capturedAt}>{data().capturedAt}</time>
              </p>
              <Show when={!data().matches.length}>
                <p>{ctx.t("unmapped")}</p>
              </Show>
              <Show when={!anchor()}>{matchPicker()}</Show>
              <Show keyed when={match()}>
                {(match) => {
                  return (
                    <div>
                      <details class="sim-disclosure">
                        <summary>Layout guides and preview</summary>
                        <Checkbox appearance="compact" checked={guides()} onChange={setGuides}>
                          Show layout guides
                        </Checkbox>
                        <Show when={data().previewEnabled && data().build?.id && data().runtimeSessionId}>
                          {(runtime) => (
                            <MappedPreview
                              {...{ onReview: reviewPreview }}
                              server={props.session.server}
                              sessionID={props.session.id}
                              udid={props.udid}
                              bundleId={bundle().trim()}
                              buildId={data().build!.id}
                              runtimeSessionId={runtime()}
                              match={match}
                            />
                          )}
                        </Show>
                        {props.renderPreview?.({
                          session: props.session,
                          udid: props.udid,
                          bundleId: bundle().trim(),
                          identifier: props.identifier,
                          match,
                        })}
                      </details>
                    </div>
                  )
                }}
              </Show>
            </>
          )}
        </Show>
      </Show>
      <Show when={!anchor() && error()}>
        <p role="alert">{error()}</p>
      </Show>
      <InspectorDetails
        element={props.element}
        identifier={props.identifier}
        viewHierarchy={props.viewHierarchy}
        match={match()}
        udid={props.udid}
        runtime={props.shot.runtime}
        capturedAt={props.capturedAt}
        mapping={mapping()}
        modifiers={modifiers()}
        constraints={fieldTargets()}
        review={startComment}
        comments={
          <For each={props.pending.filter((row) => sameElement(row))}>
            {(row) => {
              const edit = () => ctx.links.open({ origin: ctx.id, href: row.id, session: props.session })

              return (
                <LineComment
                  comment={row.note}
                  onOpen={edit}
                  actions={
                    <LineCommentMenu
                      labels={{
                        moreLabel: ctx.t("common.moreOptions"),
                        editLabel: ctx.t("common.edit"),
                        deleteLabel: ctx.t("common.delete"),
                      }}
                      onEdit={edit}
                      onDelete={() => {
                        const card = props.screen.composer.notes(ctx.id).find((item) => item.href === row.id)

                        if (card) props.screen.composer.detach(card.commentID)
                      }}
                    />
                  }
                />
              )
            }}
          </For>
        }
        source={
          <>
            <For each={references()}>
              {(ref) => (
                <div class="grid gap-1 py-1">
                  <span>
                    {readable(ref.kind)} · {ref.name}
                  </span>
                  <SourceRange {...props} source={ref.source} />
                </div>
              )}
            </For>
            <Show when={!references().length}>
              <p class="text-text-weak">No verified source references.</p>
              <Show when={!native() && props.identifier}>
                <SourceCandidates {...props} identifier={props.identifier} />
              </Show>
            </Show>
          </>
        }
      />
      <ReviewEvidence {...props} includes={(row) => sameElement(row, true)} />
      <Show keyed when={anchor()}>
        {(point) => (
          <ReviewPopup
            at={point}
            selection={props.title + " · " + reviewTargetLabel(target())}
            preview={props.commentPreview}
            pending={props.commentPending}
            blocked={!!props.commentPending || !!props.commentError}
            value={note()}
            error={props.commentError || error()}
            saving={saving()}
            onInput={write}
            onSave={() => add(false)}
            onSend={() => add(true)}
            delivery={props.screen.composer.delivery()}
            onClose={closeComment}
          >
            {matchPicker()}
            <Show when={peers().length}>
              <details>
                <summary>Compare two elements</summary>
                <label>
                  Second element
                  <select
                    value={peerID()}
                    onChange={(event) => {
                      selectPeer(event.currentTarget.value)

                      if (target().startsWith("spacing:") || target().startsWith("alignment:")) changeTarget("element")
                    }}
                  >
                    <option value="">Choose an element</option>
                    <For each={peers()}>
                      {(element) => (
                        <option value={element.identifier}>
                          {element.label ? element.label + " · " : ""}
                          {element.identifier}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <Show when={peer()}>
                  <p>
                    Measured from {props.title} to {peer()?.label || peerID()} in screen points.
                  </p>
                  <div class="grid grid-cols-2 gap-1">
                    <For each={measurements()}>
                      {(m) => (
                        <Button
                          size="small"
                          aria-pressed={target() === m.target}
                          onClick={() => changeTarget(m.target)}
                        >
                          {m.label} · {m.value} pt
                        </Button>
                      )}
                    </For>
                  </div>
                </Show>
              </details>
            </Show>
            <label>
              {ctx.t("commentTarget")}{" "}
              <select value={target()} onChange={(e) => changeTarget(e.currentTarget.value)}>
                <option value="element">{ctx.t("element")}</option>
                <Show when={peer()}>
                  <optgroup label="Compare two elements">
                    <For each={measurements()}>
                      {(m) => (
                        <option value={m.target}>
                          {m.label} · {m.value} pt
                        </option>
                      )}
                    </For>
                  </optgroup>
                </Show>
                <Show when={!native() || native()?.frame}>
                  <optgroup label="Layout">
                    <For each={layoutKeys}>{(key) => <option value={"property:" + key}>{readable(key)}</option>}</For>
                  </optgroup>
                </Show>
                <Show when={appearanceKeys().length}>
                  <optgroup label="Appearance">
                    <For each={appearanceKeys()}>
                      {(key) => <option value={"property:" + key}>{readable(key)}</option>}
                    </For>
                  </optgroup>
                </Show>
                <optgroup label={ctx.t("property")}>
                  <For
                    each={Object.keys(values()).filter(
                      (key) =>
                        !key.startsWith("modifier:") && !layoutKeys.includes(key) && !appearanceKeys().includes(key),
                    )}
                  >
                    {(key) => <option value={"property:" + key}>{readable(key)}</option>}
                  </For>
                </optgroup>
                <optgroup label={ctx.t("constraint")}>
                  <For each={fieldTargets()}>
                    {(item) => (
                      <option value={item.key} title={item.identifier}>
                        {item.label}
                      </option>
                    )}
                  </For>
                  <For each={match()?.constraints}>
                    {(value, i) => <option value={"constraint-note:" + value}>Constraint description {i() + 1}</option>}
                  </For>
                </optgroup>
                <optgroup label="Modifiers">
                  <For each={modifiers()}>{(key) => <option value={key}>{key.slice(9)}</option>}</For>
                </optgroup>
              </select>
            </label>
            <Show when={sources().length > 1}>
              <label>
                {ctx.t("sourceBinding")}{" "}
                <select
                  value={sourceIndex() ?? ""}
                  onChange={(e) => {
                    setSourceIndex(Number(e.currentTarget.value))
                    setIncludeSource(undefined)
                  }}
                >
                  <option value="" disabled>
                    {ctx.t("chooseMatch")}
                  </option>
                  <For each={sources()}>
                    {(source, i) => (
                      <option value={i()}>
                        {source.file}:{source.startLine}–{source.endLine} ({source.confidence})
                      </option>
                    )}
                  </For>
                </select>
              </label>
            </Show>
            <Show when={chosenSource()}>{(source) => <SourceRange {...props} source={source()} />}</Show>
            <Show when={chosenSource()}>
              <Checkbox appearance="compact" checked={includeSource()} onChange={setIncludeSource}>
                {ctx.t("includeSource")}
              </Checkbox>
            </Show>
            <Show when={target() !== "element" && !target().startsWith("constraint-note:")}>
              <label>
                {ctx.t("expectedType")}{" "}
                <select
                  value={criterion()}
                  onChange={(e) => {
                    setCriterion(e.currentTarget.value)
                    setGoal("")
                    setTolerance("")
                  }}
                >
                  <option value="none">None</option>
                  <option value="number">Number</option>
                  <Show when={!measurements().some((m) => m.target === target())}>
                    <option value="text">Text</option>
                    <option value="boolean">Boolean</option>
                  </Show>
                </select>
              </label>
              <Show when={criterion() !== "none"}>
                <Show
                  when={criterion() !== "boolean"}
                  fallback={
                    <select
                      aria-label={ctx.t("expectedValue")}
                      value={goal() || "false"}
                      onChange={(e) => setGoal(e.currentTarget.value)}
                    >
                      <option value="false">{ctx.t("valueNo")}</option>
                      <option value="true">{ctx.t("valueYes")}</option>
                    </select>
                  }
                >
                  <TextInput
                    aria-label={ctx.t("expectedValue")}
                    type={criterion() === "number" ? "number" : "text"}
                    value={goal()}
                    onInput={(e) => setGoal(e.currentTarget.value)}
                  />
                </Show>
                <Show when={criterion() === "number"}>
                  <TextInput
                    aria-label={ctx.t("tolerance")}
                    placeholder={ctx.t("tolerance")}
                    type="number"
                    min="0"
                    step="any"
                    value={tolerance()}
                    onInput={(e) => setTolerance(e.currentTarget.value)}
                  />
                </Show>
              </Show>
            </Show>
          </ReviewPopup>
        )}
      </Show>
    </section>
  )
}

export function ReviewMarkers(props: {
  pending: readonly IosReview.Draft[]
  capture: SceneCapture
  visible(index: number): boolean
  onPick(index: number, id: string): void
}) {
  const ctx = usePlugin<typeof Simulator>()

  const markers = createMemo(() => {
    const groups = new Map<number, { id: string; count: number }>()

    const capture = props.capture
    for (const item of props.pending) {
      if (item.udid !== capture.udid) continue

      const index =
        item.viewHierarchy?.kind === "sdk"
          ? relocateLayer(item.viewHierarchy, capture)
          : !capture.native
            ? matchingReviewElement(capture.shot, item)
            : undefined

      if (index === undefined || (capture.native && !props.visible(index))) continue
      const previous = groups.get(index)

      if (previous) previous.count++
      else groups.set(index, { id: item.id, count: 1 })
    }

    return Array.from(groups, ([index, group]) => ({ index, ...group }))
  })

  return (
    <For each={markers()}>
      {(marker) => {
        const element = props.capture.shot.elements[marker.index]

        return (
          <span
            class="absolute z-10"
            style={{
              left: `clamp(0%, ${(100 * element.x) / props.capture.shot.width}%, calc(100% - 2rem))`,
              top: `clamp(0%, ${(100 * element.y) / props.capture.shot.height}%, calc(100% - 2rem))`,
            }}
          >
            <Button
              size="small"
              variant="contrast"
              aria-label={ctx.t("marker", {
                count: marker.count,
                name: element.label || element.identifier || element.role,
              })}
              data-review-marker={marker.id}
              onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
                event.currentTarget.focus({ preventScroll: true })
                props.onPick(marker.index, marker.id)
              }}
            >
              {marker.count}
            </Button>
          </span>
        )
      }}
    </For>
  )
}

function ReviewEvidence(props: PanelProps & { includes: (row: IosReview.Draft) => boolean }) {
  const ctx = usePlugin<typeof Simulator>()
  const [open, setOpen] = createSignal(false)
  const [revision, refresh] = createSignal(0)

  const history = createLatest(
    () =>
      open() && {
        api: props.session.server.client.experimental.iosReview,
        sessionID: props.session.id,
        revision: revision(),
      },
    (key, signal) => key.api.list({ sessionID: key.sessionID }, { signal }),
  )

  const comments = () => (history.latest?.comments ?? []).filter(props.includes)

  return (
    <details class="sim-disclosure" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{ctx.t("reviewEvidence")}</summary>
      <Show when={open()}>
        <Show when={history.error}>{(error) => <p role="alert">{String(error())}</p>}</Show>
        <Show when={!history.loading && !history.error && !comments().length}>
          <p>{ctx.t("noEvidence")}</p>
        </Show>
        <For each={comments().map((item) => item.id)}>
          {(id) => (
            <SentCommentEvidence
              {...props}
              record={() => comments().find((item) => item.id === id)!}
              local={ctx.stores.review(props.session).value?.find((item) => item.id === id)}
              refresh={() => refresh((n) => n + 1)}
            />
          )}
        </For>
      </Show>
    </details>
  )
}

const statusLabel = {
  DRAFT: "sentComment",
  OPEN: "sentComment",
  REOPENED: "sentComment",
  IN_PROGRESS: "reviewInProgress",
  FIX_PROPOSED: "reviewFixProposed",
  BUILDING: "reviewBuilding",
  VERIFYING: "reviewVerifying",
  AWAITING_REVIEW: "reviewAwaiting",
  RESOLVED: "reviewResolved",
  FAILED: "reviewFailed",
  OUTDATED: "reviewOutdated",
  CANNOT_VERIFY: "reviewCannotVerify",
} as const satisfies Record<IosReview.Comment["status"], string>

function SentCommentEvidence(
  props: PanelProps & {
    record: () => IosReview.Comment
    local?: {
      source?: MappedSource
      beforeImage?: string
    }
    refresh: () => void
  },
) {
  const ctx = usePlugin<typeof Simulator>()
  const [busy, setBusy] = createSignal(false)
  const [error, fail] = createSignal("")
  const row = props.record

  const displayValue = (value: string | number | boolean | undefined) =>
    Predicate.isBoolean(value) ? ctx.t(value ? "valueYes" : "valueNo") : value

  const source = createMemo(
    () =>
      props.local?.source ??
      Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(ReviewSource))(row()?.mapping)),
  )

  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())

  type Evidence = Awaited<ReturnType<typeof props.session.server.client.experimental.iosReview.evidence>>

  const [pictures, setPictures] = createSignal<Partial<Record<IosReview.EvidenceKind, Evidence>>>({})
  const labels = { before: "saved", after: "current", reference: "reference", annotation: "annotation" } as const
  const kinds = ["before", "after", "reference", "annotation"] as const

  const [annotation, annotate] = createSignal<{ image: string; revision: number; opener: HTMLButtonElement }>()

  function closeAnnotation() {
    const opener = annotation()?.opener
    annotate(undefined)
    queueMicrotask(() => {
      if (opener?.isConnected) opener.focus()
    })
  }

  async function saveAnnotation(image: string) {
    const selection = annotation()

    if (!selection) throw new Error("Select an image to annotate.")

    try {
      fail("")
      await attachPicture("annotation", image, selection.revision)
    } catch (cause) {
      if (!lifetime.signal.aborted) fail(String(cause))
      throw cause
    }
  }

  async function attachPicture(kind: "annotation" | "reference", image: string, revision: number) {
    const api = props.session.server.client.experimental.iosReview
    const key = { sessionID: props.session.id, id: row().id, kind }
    const options = { signal: lifetime.signal }
    const request = api.attach({ ...key, revision, image }, options)
    const attached = kind === "reference" ? await optionalEvidence(request) : await request

    if (!attached) return
    const result = await api.evidence(key, options)

    if (!lifetime.signal.aborted) setPictures((current) => ({ ...current, [kind]: result }))
  }

  async function evidence(action: "load" | "after" | File) {
    if (busy()) return
    const { id, revision } = row()
    const sessionID = props.session.id
    const api = props.session.server.client.experimental
    const options = { signal: lifetime.signal }
    setBusy(true)
    fail("")

    try {
      if (action === "load") {
        const entries = await Promise.all(
          kinds.map(async (kind) => {
            const result = await optionalEvidence(api.iosReview.evidence({ sessionID, id, kind }, options))

            return [kind, result] as const
          }),
        )

        setPictures(Object.fromEntries(entries))

        return
      }

      if (action === "after") {
        await api.iosReview.capture({ sessionID, id, revision, kind: "after" }, options)
        const result = await api.iosReview.evidence({ sessionID, id, kind: "after" }, options)
        setPictures((current) => ({ ...current, after: result }))

        return
      }

      const image = await referenceThumbnail(action)

      await attachPicture("reference", image, revision)
    } catch (cause) {
      if (!lifetime.signal.aborted) fail(String(cause))
    } finally {
      if (!lifetime.signal.aborted) setBusy(false)
    }
  }

  async function verify() {
    if (busy()) return
    setBusy(true)
    fail("")

    try {
      const { id, revision } = row()
      await props.session.server.client.experimental.iosReview.mutate(
        { sessionID: props.session.id, id, revision, action: { type: "verify" } },
        { signal: lifetime.signal },
      )
    } catch (cause) {
      if (!lifetime.signal.aborted) fail(String(cause))
    } finally {
      if (!lifetime.signal.aborted) {
        setBusy(false)
        props.refresh()
      }
    }
  }

  return (
    <article
      id={"simulator-review-" + row().id}
      tabindex="-1"
      class="grid gap-2 rounded-md border border-v2-border-border-muted bg-v2-background-bg-base p-3"
    >
      <strong>{row().title}</strong>
      <span class="text-12-regular text-v2-text-text-muted">
        {reviewTargetLabel(row().target, row().before)}{" "}
        <Show when={row().peer}>{(p) => <>· {p().title || p().identifier} </>}</Show>· r{row().revision}
      </span>
      <Badge class="justify-self-start" variant="accent">
        {ctx.t(statusLabel[row().status])}
      </Badge>
      <p class="whitespace-pre-wrap">{row().note}</p>
      <Show when={source()}>{(source) => <SourceRange {...props} suggestion source={source()} />}</Show>
      <Show when={row().expected}>
        {(expected) => (
          <p>
            {ctx.t("expectedValue")}: {displayValue(expected().value)}
            {expected().tolerance !== undefined && " ± " + expected().tolerance}
          </p>
        )}
      </Show>
      <details
        onToggle={(event) => {
          if (event.currentTarget.open) void evidence("load")
        }}
      >
        <summary>{ctx.t("compare")}</summary>
        <p class="whitespace-pre-wrap">{row().before}</p>
        <Show when={!pictures().before && props.local?.beforeImage}>
          {(src) => <img alt={ctx.t("saved")} src={src()} />}
        </Show>
        <For each={kinds}>
          {(kind) => (
            <Show when={pictures()[kind]}>
              {(src) => (
                <figure>
                  <img src={src().image} alt={ctx.t(labels[kind])} />
                  <figcaption>
                    {ctx.t(labels[kind])} ·{" "}
                    {src().source === "simulator" ? "App-captured image" : "User-provided attachment"}
                    <Show
                      when={src().source === "simulator" && src().capture}
                      fallback={
                        <Show when={src().attachedAt}>
                          {(at) => (
                            <>
                              {" "}
                              · Attached <time dateTime={at()}>{at()}</time>
                            </>
                          )}
                        </Show>
                      }
                    >
                      {(capture) => (
                        <>
                          {" "}
                          · Captured <time dateTime={capture().capturedAt}>{capture().capturedAt}</time> · Build{" "}
                          {capture().buildId} · Runtime {capture().runtimeSessionId}
                        </>
                      )}
                    </Show>
                  </figcaption>
                  <Show when={kind !== "annotation"}>
                    <Button
                      size="small"
                      disabled={busy() || !!annotation()}
                      aria-label={"Draw annotation on " + ctx.t(labels[kind])}
                      onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) =>
                        annotate({ image: src().image, revision: row().revision, opener: event.currentTarget })
                      }
                    >
                      Draw annotation
                    </Button>
                  </Show>
                </figure>
              )}
            </Show>
          )}
        </For>
        <Show keyed when={annotation()}>
          {(selection) => (
            <div
              tabIndex={-1}
              ref={(el) =>
                queueMicrotask(() => {
                  if (el.isConnected) el.focus()
                })
              }
            >
              <AnnotationEditor image={selection.image} onSave={saveAnnotation} onClose={closeAnnotation} />
            </div>
          )}
        </Show>
        <Button
          size="small"
          disabled={busy() || row().viewHierarchy?.kind === "sdk" || !row().bundleId || !row().identifier}
          onClick={() => void evidence("after")}
        >
          {ctx.t("recaptureEvidence")}
        </Button>
        <label>
          {ctx.t("reference")}
          <input
            type="file"
            accept="image/*"
            disabled={busy()}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ""

              if (file) void evidence(file)
            }}
          />
        </label>
      </details>
      <Show when={row().verification}>
        {(verification) => (
          <div role="status">
            <strong>{verification().outcome}</strong> · {verification().reason}
            <Show when={verification().actual !== undefined}>
              <p>
                {ctx.t("observed")}: {displayValue(verification().actual)}
              </p>
            </Show>
            <time>{verification().capturedAt ?? verification().at}</time>
          </div>
        )}
      </Show>
      <For each={row().replies}>
        {(entry) => (
          <p>
            <strong>{entry.author}</strong> · {entry.text} <time>{entry.at}</time>
          </p>
        )}
      </For>
      <Show when={row().expected}>
        <Button size="small" disabled={busy() || row().status === "RESOLVED"} onClick={() => void verify()}>
          {ctx.t("verifyExpected")}
        </Button>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </article>
  )
}
