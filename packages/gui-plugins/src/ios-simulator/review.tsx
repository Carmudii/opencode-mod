import { createMemo, createSignal, For, Show, onCleanup, type JSX } from "solid-js"
import { createKeyed, createLatest, usePlugin, type ComposerNote, type PanelProps } from "@opencode/plugin/gui"
import { Option, Predicate, Schema } from "effect"
import { relocateLayer, type SceneCapture } from "./debugger-scene"
import { ReviewPopup, type CommentAnchor } from "./review-popup"
import { InspectorDetails } from "./inspector-details"
import { SourceCandidates } from "./source-candidates"
import { resolveSourceRange } from "./source-navigation"
import { ReviewSource } from "./index"
import { IosReview } from "@opencode/schema/ios-review"
import { Button } from "@opencode/ui/button"
import { Checkbox } from "@opencode/ui/checkbox"
import { TextInput } from "@opencode/ui/text-input"
import { LineComment, LineCommentMenu } from "@opencode/ui/line-comment"
import { uuid } from "@opencode/util/uuid"
import { FileSource } from "../file/contract"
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

function reviewNote(origin: string, item: IosReview.Draft, image?: string): ComposerNote {
  const { note, ...context } = item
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
    ...(image && { image }),
    comment: note,
  }
}

function SourceRange(props: PanelProps & { source: MappedSource }) {
  const ctx = usePlugin<typeof Simulator>()
  const files = ctx.use(FileSource)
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
      ctx.toast.show({ title: ctx.t("outside"), variant: "error" })

      return
    }

    setChecking(true)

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
      ctx.toast.show({ title: cause instanceof Error ? cause.message : String(cause), variant: "error" })
    } finally {
      if (!lifetime.signal.aborted) setChecking(false)
    }
  }

  return (
    <Button size="small" disabled={checking() || files().status !== "active"} onClick={() => void jump()}>
      {props.source.file}:{props.source.startLine}–{props.source.endLine} ({props.source.confidence})
    </Button>
  )
}

export type ReviewPreviewProps = Pick<PanelProps, "session"> & {
  udid: string
  bundleId: string
  identifier: string
  match: ExperimentalIosSimulatorSourceMapOutput["matches"][number]
}

export type ReviewMeasurements = Pick<
  Parameters<typeof InspectorDetails>[0],
  "mapping" | "match" | "modifiers" | "constraints"
>

export function ReviewTarget(
  props: PanelProps &
    (
      | { element: Component; viewHierarchy?: IosReview.ViewHierarchy }
      | { element?: undefined; viewHierarchy: Extract<IosReview.ViewHierarchy, { kind: "sdk" }> }
    ) & {
      onMeasurements?: (read: (() => ReviewMeasurements) | undefined) => void
      onLayout?: (value: LayoutState | undefined) => void
      renderPreview?: (selection: ReviewPreviewProps) => JSX.Element
      pending: readonly IosReview.Draft[]
      commentAt?: CommentAnchor
      commentPreview?: string
      pinnedOnly?: boolean
      commentPending?: boolean
      commentError?: string
      foregroundBundleId?: string
      onCommentClose?: () => void
      onCommentOpenChange?: (open: boolean) => void
      initialBundleId?: string
      capturedAt?: string
      isolatedTexture?: string
      screenCrop?: () => Promise<string> | undefined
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
      props.pinnedOnly ||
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
  const fail = (title: string) => ctx.toast.show({ title, variant: "error" })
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

  createKeyed(() => props.commentError || undefined, fail)
  createKeyed(
    () => query()?.bundleId === bundle().trim() && result.error,
    (cause) => fail(cause instanceof Error ? cause.message : String(cause)),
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

  props.onMeasurements?.(() => ({
    mapping: mapping(),
    match: match(),
    modifiers: modifiers(),
    constraints: fieldTargets(),
  }))
  onCleanup(() => props.onMeasurements?.(undefined))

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
  let opened: ReturnType<typeof IosReview.selectedView> | undefined
  const [capturedPreview, setCapturedPreview] = createSignal<string>()
  const [cropping, setCropping] = createSignal(false)
  const preview = () => props.commentPreview ?? capturedPreview()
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
    setCapturedPreview(undefined)
    setAnchor(undefined)
    write("")
    props.onCommentClose?.()

    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  function openAt(point: CommentAnchor) {
    const view = props.viewHierarchy
    opened = view && IosReview.selectedView(view)
    setCropping(false)
    setCapturedPreview(view?.kind === "sdk" ? props.isolatedTexture : undefined)
    setAnchor(point)

    if (props.commentPending || props.commentError || preview()) return
    const crop = props.screenCrop?.() ?? (view?.kind !== "sdk" && props.element && thumbnail(props.shot, props.element))

    if (!crop) return

    setCropping(true)
    void crop
      .catch((cause) => {
        if (anchor() === point) fail(cause instanceof Error ? cause.message : String(cause))

        return undefined
      })
      .then((image) => {
        if (anchor() !== point) return
        setCapturedPreview(image)
        setCropping(false)
      })
  }

  function startComment(key: string, trigger?: HTMLElement) {
    if (saving()) return
    const active = document.activeElement
    const button = trigger ?? (active instanceof HTMLElement && section.contains(active) ? active : section)
    const rect = button.getBoundingClientRect()
    changeTarget(key)
    openAt({ x: rect.left, y: rect.bottom, trigger: button })
  }

  createKeyed(
    () => props.commentAt,
    (point) => {
      changeTarget("element")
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
    if (saving() || cropping() || props.commentPending || props.commentError || !note().trim()) return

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

    try {
      const spatial = opened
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

      const bundleId = props.pinnedOnly
        ? undefined
        : (view?.bundleId ?? (props.identifier ? (props.foregroundBundleId ?? bundle().trim()) : undefined))

      const record: IosReview.Draft = {
        ...(expected && { expected }),
        ...((snapshot?.capturedAt || props.capturedAt) && { capturedAt: snapshot?.capturedAt || props.capturedAt }),
        ...(snapshot?.build?.id && { buildId: snapshot.build.id }),
        ...(snapshot?.runtimeSessionId && { runtimeSessionId: snapshot.runtimeSessionId }),
        screen: sdkScreen ?? { width: props.shot.width, height: props.shot.height },
        target: !view && !props.identifier && element?.role === "Region" && focus === "element" ? "region" : focus,
        ...(comparison && { peer: comparison }),
        ...(bundleId && { bundleId }),
        ...(spatial && { viewHierarchy: spatial }),
        ...(view
          ? {
              capturedAt: view.capturedAt,
              buildId: view.buildId,
              runtimeSessionId: view.runtimeSessionId,
              path: view.path,
            }
          : {
              ...(element?.path && {
                accessibilityPath: { kind: props.shot.hierarchyKind ?? "full", path: element.path },
              }),
              ...(picked && { path: picked.path }),
            }),
        ...(source &&
          includeSource() && {
            mapping: JSON.stringify({ ...source, provenance: "client-submitted source suggestion" }),
          }),
        before,
        id: uuid(),
        udid: props.udid,
        identifier: props.identifier,
        title: props.title,
        properties: context.slice(0, 32768),
        note: note().trim(),
      }

      if (ctx.sessions.current()?.visit !== session.visit) return

      props.screen.composer.attach(reviewNote(ctx.id, record, preview()))

      if (sendNow) props.screen.composer.send(record.id)

      if (anchor() === opening) closeComment()
    } catch (cause) {
      if (anchor() === opening) fail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      save(false)
    }
  }

  function sameElement(row: IosReview.Draft) {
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

    const index = matchingReviewElement(props.shot, row)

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
      <Show keyed when={anchor()}>
        {(point) => (
          <ReviewPopup
            at={point}
            title={props.title}
            facts={{
              frame: props.viewHierarchy ? props.viewHierarchy.frame : props.element,
              screen: props.shot,
              source: props.viewHierarchy?.kind === "sdk" ? "UIKit SDK" : "Accessibility snapshot",
              role: props.viewHierarchy?.kind === "sdk" ? props.viewHierarchy.className : props.element?.role,
              identifier: props.identifier,
              label: props.element?.label !== props.title ? props.element?.label : undefined,
              path: props.viewHierarchy?.path ?? props.element?.path,
            }}
            selection={props.title + " · " + reviewTargetLabel(target())}
            preview={preview()}
            pending={props.commentPending}
            blocked={cropping() || !!props.commentPending || !!props.commentError}
            value={note()}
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
