import { batch, createMemo, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { unwrap } from "solid-js/store"
import { createKeyed, createLatest, Style, usePanel, usePlugin, type PanelProps } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { IconButton } from "@opencode/ui/icon-button"
import { Popover } from "@opencode/ui/popover"
import { ResizeHandle } from "@opencode/ui/resize-handle"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import { Select } from "@opencode/ui/select"
import { TextInput } from "@opencode/ui/text-input"
import { uuid } from "@opencode/util/uuid"
import { IosReview } from "@opencode/schema/ios-review"
import { capture, conflictingCells, confirmedMetadata, sameTargetGeometry, settledCapture } from "./api"
import { accessibilityVisibleRects } from "./ax-screen-targets"
import Controls, { type DisplayFrame } from "./controls"
import Hierarchy from "./hierarchy"
import {
  captureLayers,
  debuggerRows,
  relocateLayer,
  screenTargets,
  selectedLayer,
  type SceneCapture,
} from "./debugger-scene"
import ViewDebugger from "./view-debugger"
import debuggerCss from "./view-debugger.css?inline"
import InspectorCanvas, { InspectorOverlay, type CommentAnchor } from "./inspector-canvas"
import { guardKeyboardSwipe, inspectTap, keyboardSwipe } from "./inspect-action"
import { inspectScrollInput } from "./inspect-scroll-input"
import { createScrollLaneEvidence } from "./scroll-lane"
import { InspectorDetails } from "./inspector-details"
import type Simulator from "./index"
import { SimulatorLoading } from "./loading"
import {
  prefetchInspection,
  finishInspection,
  type PairedInspection,
  type InspectionHandoff,
  type InspectionScope,
} from "./inspection-prefetch"
import { inspectionFrames, packetCapture } from "./inspection-frames"
import { createVisualTracker } from "./visual-tracker"
import { liveHierarchy } from "./live-hierarchy"
import { nativeVideo, type Picture } from "./live-frame"
import type { LayoutState } from "./layout-overlay"
import Project from "./project"
import InspectorStatus from "./inspector-status"
import { ReviewTarget, type ReviewMeasurements } from "./review"
import {
  elementLocator,
  matchingElement,
  measuredForeground,
  conflictingApplications,
  thumbnail,
  type Component,
  type ElementLocator,
} from "./review-evidence"
import type { Detail, HierarchyMemory, Mode, SimulatorResume } from "./resume"
import System from "./system"
import css from "./panel.css?inline"
import hierarchyCss from "./hierarchy.css?inline"
import layoutOverlayCss from "./layout-overlay.css?inline"

type Selection = { capture: SceneCapture; element: Component; index?: number }

type Side = "hierarchy" | "properties"

const freshFor = 5_000

export default function Inspector(props: PanelProps & { resume: SimulatorResume }) {
  const ctx = usePlugin<typeof Simulator>()
  const panel = usePanel()
  ctx.add(Style, [css, hierarchyCss, layoutOverlayCss, debuggerCss].join("\n"))
  const resume = props.resume
  const captureCamera = (resume.captureCamera ??= {})
  const liveCamera = (resume.liveCamera ??= {})
  const [mode, setMode] = createSignal<Mode>(resume.mode)
  const inspect = () => mode() === "Inspect"
  const [view3D, setView3D] = createSignal(resume.view3D ?? false)
  const livePreference = () => ctx.stores.watchLive(props.session)
  const liveMode = () => inspect() && !view3D() && livePreference().value?.enabled === true
  const [requestedApp, requestApp] = createSignal<{ udid: string; value: string }>()
  const [editingApp, editApp] = createSignal<string>()
  const [layerRevision, recaptureLayers] = createSignal(resume.layerRevision ?? 0)
  const [lastLayers, setLastLayers] = createSignal(resume.layers?.capture)
  const [side, setSide] = createSignal<Side>()
  const widths = ctx.stores.paneWidths(props.session)
  const treeWidth = () => widths.value?.hierarchy
  const propertiesWidth = () => widths.value?.properties
  let treePane: HTMLElement | undefined
  let propertiesPane: HTMLElement | undefined
  let paneTrigger: HTMLElement | undefined
  const [tools, setTools] = createSignal(false)
  const [system, setSystem] = createSignal(false)
  const [drawing, draw] = createSignal(false)
  const [layout, setLayout] = createSignal<LayoutState>()
  const pair = resume.paired
  const previous = pair?.scene === resume.scene && pair.revision === resume.revision ? pair : resume.capture
  const target = resume.selection
  const layer = resume.layerSelection

  const index =
    previous && layer?.udid === previous.udid && layer.scene === previous.scene
      ? relocateLayer(layer.target, previous)
      : previous && target?.udid === previous.udid && target.scene === previous.scene
        ? matchingElement(previous.shot, target)
        : undefined

  const [picked, select] = createSignal<Selection | undefined>(
    previous && index !== undefined && previous.shot.elements[index]
      ? { capture: previous, element: previous.shot.elements[index], index }
      : undefined,
  )

  const [hover, setHover] = createSignal<number>()
  const [nativeSelection, selectNative] = createSignal(resume.layerSelection)
  const [anchor, setAnchor] = createSignal<CommentAnchor>()
  const [frozen, freeze] = createSignal<SceneCapture>()
  const [attached, setAttached] = createSignal(false)
  const [scene, changeScene] = createSignal(resume.scene)
  const [detail, setDetail] = createSignal<Detail>(resume.detail)
  const [revision, refresh] = createSignal(resume.revision)
  const [discovery, rediscover] = createSignal(resume.discovery)
  onCleanup(() => {
    resume.scene = scene()
    resume.detail = detail()
    resume.mode = mode()
    resume.view3D = view3D()
    resume.layerRevision = layerRevision()
    resume.revision = revision()
    resume.discovery = discovery()
  })
  const [visible, setVisible] = createSignal(!document.hidden)
  const visibility = () => setVisible(!document.hidden)
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))

  const preference = () => ctx.stores.device(props.session)
  const api = () => props.session.server.client.experimental.iosSimulator

  const list = createLatest(
    () => panel.visible() && visible() && { api: api(), revision: discovery() },
    async (key, signal) => {
      const saved = resume.devices

      if (saved && saved.revision === key.revision && performance.now() - saved.received < freshFor) return saved.items
      const items = (await key.api.devices({ signal })).devices

      if (!signal.aborted) resume.devices = { items, received: performance.now(), revision: key.revision }

      return items
    },
  )

  const devices = () => (list.error ? [] : (list.latest ?? resume.devices?.items ?? []))

  const device = createMemo(() => {
    const stored = preference().value

    if (!stored) return

    return stored.udid ? devices().find((item) => item.udid === stored.udid) : devices()[0]
  })

  const deviceId = createMemo(() => device()?.udid)
  const [foreground, setForeground] = createSignal<{ udid: string; bundleId?: string }>()

  function observeForeground(udid: string, tree: Pick<SceneCapture["shot"], "elements">) {
    const measured = measuredForeground(tree)

    if (udid !== deviceId() || !measured) return
    setForeground((previous) =>
      previous?.udid === udid && previous.bundleId === measured.bundleId
        ? previous
        : { udid, bundleId: measured.bundleId },
    )
  }

  const [foregroundRevision, discoverForeground] = createSignal(0)
  const [restored, setRestored] = createSignal(pair)
  const [obsoleteCapture, invalidateCapture] = createSignal(pair ? resume.capture : undefined)

  function savedPair() {
    const saved = restored()

    if (saved && saved.udid === deviceId() && saved.scene === scene() && saved.revision === revision()) return saved
  }

  function priorPublication(udid: string) {
    const last = resume.previous

    if (last?.udid === udid && last.scene === scene() && last.revision === revision()) return last
  }

  function sdkBundle(udid: string) {
    const measured = foreground()

    if (measured?.udid === udid) return measured.bundleId

    return (
      savedPair()?.native?.scene.bundleId ??
      priorPublication(udid)?.bundleId ??
      ctx.stores.bundles(props.session).value?.[udid]
    )
  }

  const sdkFrames = inspectionFrames(
    () => {
      const udid = deviceId()

      if (!udid || view3D() || !visible() || !panel.visible()) return
      const bundleId = sdkBundle(udid)

      if (!bundleId) return
      const saved = savedPair()
      const prior = priorPublication(udid)

      const previous =
        saved?.native?.scene.bundleId === bundleId
          ? saved.publication
          : prior?.bundleId === bundleId
            ? prior.publication
            : undefined

      return { api: api(), udid, session: props.session, bundleId, previous }
    },
    () => {
      // Dropping a paired foreground cannot revive hits from before that app, rotation or input.
      resume.paired = undefined
      discoverForeground((value) => value + 1)

      if (!frozen()) changeScene((value) => value + 1)
      resume.received = undefined
    },
  )

  const packet = sdkFrames.latest

  const returningPair = createMemo(() => {
    if (visible() && panel.visible() && inspect() && !view3D() && !packet()) return savedPair()
  })

  function finishNativeReturn() {
    const saved = savedPair()

    if (!saved) return

    if (liveMode()) {
      const { image, width, height } = saved.shot
      resume.lastFrame = {
        udid: saved.udid,
        scene: saved.scene,
        revision: saved.revision,
        frame: { image, width, height },
      }
    }

    resume.paired = undefined
    setRestored(undefined)
  }

  const watching = () => liveMode() && !packet() && !frozen()?.native
  const [scrollDrain, setScrollDrain] = createSignal<{ udid: string; promise: Promise<void> }>()

  const draining = createMemo(() => {
    const drain = scrollDrain()

    return inspect() && !!drain && drain.udid === deviceId()
  })

  const [displayReader, setDisplayReader] = createSignal<() => DisplayFrame | undefined>()
  const displayedFrame = () => displayReader()?.()

  const [handoff, setHandoff] = createSignal<{
    udid: string
    api: ReturnType<typeof api>
    scene: number
    revision: number
    frame: DisplayFrame
  }>()

  const handoffFrame = () => {
    const saved = handoff()

    if (
      saved &&
      saved.udid === deviceId() &&
      saved.api === api() &&
      saved.scene === scene() &&
      saved.revision === revision()
    )
      return saved.frame
  }

  createKeyed(
    () => !visible() || !panel.visible(),
    () => {
      setHandoff(undefined)
      setRestored(resume.paired)

      if (resume.paired) invalidateCapture(resume.capture)
    },
  )
  const [swiping, setSwiping] = createSignal(false)
  const [scrollUpdate, updateScroll] = createSignal(0)
  const [scrollPending, setScrollPending] = createSignal(false)
  let scrollPacket: ReturnType<typeof packet>
  const [awaitingScroll, setAwaitingScroll] = createSignal<number>()
  const [scrollPicture, setScrollPicture] = createSignal<string>()

  const warm = prefetchInspection(
    () => {
      const udid = deviceId()
      const displayed = !inspect() && !packet() && !scrollDrain() && visible() && panel.visible() && displayedFrame()

      if (!udid || !displayed) return

      return {
        api: api(),
        session: props.session,
        udid,
        scene: scene(),
        revision: revision(),
        displayed,
        afterScroll: resume.scrolledDevice === udid,
      }
    },
    (pair) => observeForeground(pair.udid, pair.capture.shot),
  )

  const [preview, setPreview] = createSignal<PairedInspection>()

  const [inspectionRequest, requestInspection] = createSignal<
    InspectionScope & InspectionHandoff & { afterScroll: boolean }
  >()

  createKeyed(
    () => !visible() || !panel.visible(),
    () => {
      requestInspection(undefined)
      setPreview(undefined)
    },
  )

  createKeyed(
    () => !!packet(),
    () => {
      const saved = savedPair()

      if (saved?.native) {
        setForeground({ udid: saved.udid, bundleId: saved.native.scene.bundleId })
        setRestored(undefined)
      }

      invalidateCapture(resume.capture)
      resume.received = undefined
      requestInspection(undefined)
      setPreview(undefined)
    },
  )

  const switchPreview = () => {
    const saved = preview()

    if (
      inspect() &&
      !view3D() &&
      !draining() &&
      visible() &&
      panel.visible() &&
      saved &&
      saved.session === props.session &&
      saved.api === api() &&
      saved.capture.udid === deviceId() &&
      saved.capture.revision === revision() &&
      saved.capture.scene === scene()
    )
      return saved
  }

  let watchSeed: { capture: SceneCapture; index?: number; sessionID: string; scene: number } | undefined
  const [elementRefresh, refreshElements] = createSignal(0)
  const refreshLive = () => watching() && !frozen() && !!deviceId()

  const [observed, setObserved] = createSignal<() => Picture | undefined>()
  const [pixels, setPixels] = createSignal<() => HTMLImageElement | undefined>()
  const [scrollLane, setScrollLane] = createSignal<ReturnType<typeof createScrollLaneEvidence>>()

  const laneStamp = createMemo(() => {
    const sample = scrollLane()

    if (!sample || awaitingScroll() === undefined) return
    const picture = observed()?.()
    const image = pixels()?.()

    if (picture && image?.currentSrc === picture.image) return sample(image)
  })

  // Only the primary selection drives Properties and device actions. Secondary
  // outlines are rebound to the current app and record, never to a reused index.
  type Tree = Parameters<typeof matchingElement>[0]

  type Pin = { locator: ElementLocator; layer?: IosReview.ViewHierarchy }

  const [pins, setPins] = createSignal<Pin[]>([])

  function resolvePins(tree: Tree, capture?: SceneCapture) {
    const found = new Map<number, Pin>()

    for (const pin of pins()) {
      const index = pin.layer
        ? capture && relocateLayer(pin.layer, capture)
        : !capture?.native
          ? matchingElement(tree, pin.locator)
          : undefined

      if (index === undefined) continue
      const row = tree.elements[index]

      if (
        row &&
        row.label === pin.locator.label &&
        row.role === pin.locator.role &&
        row.identifier === pin.locator.identifier
      )
        found.set(index, pin)
    }

    return found
  }

  function choose(
    tree: Tree,
    primary: number | undefined,
    hit: number,
    shift: boolean | "comment",
    capture?: SceneCapture,
  ) {
    if (shift === "comment" && hit === primary) return hit

    // Taps toggle members independently of the browser's multi-click count.
    const group = resolvePins(tree, capture)

    if (shift !== true && hit !== primary && !group.has(hit)) {
      setPins([])

      return hit
    }

    const row = primary === undefined ? undefined : tree.elements[primary]

    if (primary !== undefined && row) {
      const layer = capture?.native ? selectedLayer(capture, primary) : undefined

      if (!capture?.native || layer) group.set(primary, { locator: elementLocator(tree, row), layer })
    }

    const removed = group.delete(hit)
    const next = removed && shift !== "comment" ? Array.from(group.keys()).at(-1) : hit

    if (next !== undefined) group.delete(next)
    setPins(Array.from(group.values()))

    return next
  }

  const [previewRect, setPreviewRect] = createSignal<Projection["rect"]>()

  const live = liveHierarchy(
    () => {
      const udid = deviceId()

      if (watching() && !draining() && panel.visible() && visible() && udid)
        return {
          api: api(),
          sessionID: props.session.id,
          udid,
          scene: scene(),
          refresh: elementRefresh(),
          afterScroll: resume.scrolledDevice === udid,
          scrollUpdate: scrollUpdate(),
          paused: swiping(),
        }
    },
    (key) => {
      const seed = watchSeed
      watchSeed = undefined

      if (seed?.capture.udid === key.udid && seed.sessionID === key.sessionID && seed.scene === key.scene) return seed
      const last = resume.live

      if (last?.capture.udid === key.udid && last.scene === key.scene) return last
    },
    () => observed()?.(),
    () => (awaitingScroll() !== undefined && scrollLane() ? laneStamp : undefined),
    (tree) => {
      observeForeground(tree.udid, tree)
      finishNativeReturn()
    },
    choose,
    previewRect,
  )

  // Save display facts only. A remounted Live reader starts without a cursor or verified hit targets.
  createKeyed(
    () => {
      const tree = live.tree()

      return tree?.cursor ? { tree, scene: scene(), index: live.selected() } : undefined
    },
    ({ tree, scene, index }) => {
      resume.live = {
        scene,
        capture: {
          udid: tree.udid,
          at: tree.capturedAt,
          shot: {
            elements: tree.elements,
            width: tree.width,
            height: tree.height,
            hierarchyKind: tree.hierarchyKind,
          },
        },
        index,
      }
    },
  )

  createKeyed(
    () => {
      const request = inspectionRequest()

      return request &&
        inspect() &&
        !view3D() &&
        !draining() &&
        visible() &&
        panel.visible() &&
        request.session === props.session &&
        request.api === api() &&
        request.udid === deviceId() &&
        request.scene === scene() &&
        request.revision === revision()
        ? request
        : undefined
    },
    (request) => {
      const controller = new AbortController()
      onCleanup(() => {
        controller.abort()
        request.flight?.controller.abort()
      })
      void finishInspection(request, request.flight, controller.signal, request.afterScroll)
        .then((result) => {
          if (controller.signal.aborted || !result) return
          batch(() => {
            setPreview(result)

            if (watching()) live.offer(result.capture)
          })
        })
        .catch(() => {
          // The regular Capture or Live observation remains authoritative when pairing fails.
        })
    },
  )

  let identityProbe: { udid: string; session: typeof props.session; probe: number } | undefined
  // A directly opened Interact panel may have neither a Capture nor a Watch tree.
  // Probe identity once per scope/withdrawal, after input settles. Pixels always
  // come from the verified SDK packet, never from this discovery read.
  createKeyed(
    () => {
      const udid = deviceId()
      const probe = foregroundRevision()

      if (!udid || inspect() || view3D() || scrollDrain() || packet() || !visible() || !panel.visible()) return

      if (!probe && foreground()?.udid === udid) return

      return { api: api(), udid, session: props.session, probe }
    },
    (key) => {
      const controller = new AbortController()

      const timer = setTimeout(async () => {
        if (
          identityProbe?.session === key.session &&
          identityProbe.udid === key.udid &&
          identityProbe.probe === key.probe
        )
          return

        try {
          const tree = await key.api.liveHierarchy({ udid: key.udid }, { signal: controller.signal })

          if (controller.signal.aborted) return

          if (tree.kind === "hierarchy" && tree.udid === key.udid && measuredForeground(tree)) {
            identityProbe = key
            observeForeground(key.udid, tree)

            return
          }
        } catch {
          // The quick snapshot can still supply the app root on older devices.
        }

        if (controller.signal.aborted) return

        try {
          const shot = await capture(key.api, key.udid, controller.signal, "quick")

          if (!controller.signal.aborted) observeForeground(key.udid, shot)
        } catch {
          // Discovery is optional. The normal AX inspector remains available.
        } finally {
          if (!controller.signal.aborted) identityProbe = key
        }
      }, 300)

      onCleanup(() => {
        clearTimeout(timer)
        controller.abort()
      })
    },
    { equals: (a, b) => a.api === b.api && a.udid === b.udid && a.session === b.session && a.probe === b.probe },
  )

  const liveElement = createMemo(() => {
    const index = live.selected()

    return index === undefined ? undefined : live.tree()?.elements[index]
  })

  const liveNotice = createMemo(() => {
    if (!watching() || returningPair()) return
    const tree = live.tree()

    if (live.unavailable()) return tree ? ctx.t("liveTreeStale") : undefined

    // A passive return rechecks the cached rows in place. Explicit reads still show their progress.
    const resuming = tree && !tree.cursor && tree.elements === resume.live?.capture.shot.elements

    if (live.checking() && !resuming) return ctx.t("liveTreeUpdating")
  })

  const [liveTools, setLiveTools] = createSignal<JSX.Element>()
  const [liveReview, setLiveReview] = createSignal<Selection & { point: CommentAnchor }>()
  const [liveEvidence, setLiveEvidence] = createSignal<Selection>()
  const [livePreview, setLivePreview] = createSignal<string>()
  const [liveReviewLoading, setLiveReviewLoading] = createSignal(false)
  const [liveReviewError, setLiveReviewError] = createSignal("")
  let liveRequest: AbortController | undefined

  const matchesDisplay = createMemo(() => {
    const tree = live.tree()

    if (!tree?.cursor || tree.width <= 0 || tree.height <= 0) return false
    const picture = observed()?.()

    if (!picture || Math.sign(picture.imageWidth - picture.imageHeight) !== Math.sign(tree.width - tree.height))
      return false
    // sim-video rounds its two scaled pixel axes independently.

    return (
      Math.abs(picture.imageWidth * tree.height - picture.imageHeight * tree.width) <= Math.max(tree.width, tree.height)
    )
  })

  const aligned = () => matchesDisplay() && !live.unavailable() && !live.checking()

  const pendingRemoval = () => !!live.preview() && live.preview()?.index === live.selected()
  const visibleSelection = () => (pendingRemoval() ? undefined : (live.preview()?.index ?? live.selected()))

  function cancelPoint() {
    if (live.pendingPoint()?.shift || pendingRemoval()) live.select(live.selected())
    else deselect()
  }

  function inspectPoint(event: MouseEvent & { currentTarget: HTMLDivElement }) {
    if (!watching() || returningPair() || swiping() || draining() || drawing() || liveReview()) return
    const target = event.target

    // Keep the handler on the stable screen. Motion can replace the hit buttons
    // between down and up, and scrolling can keep the entire hit map suspended.
    if (
      !(target instanceof HTMLElement) ||
      !target.matches(".sim-screen, img, [data-inspect-point]") ||
      target.closest('[data-pan="true"]')
    )
      return

    const tree = live.tree()

    if (!tree || !matchesDisplay() || (!scrollPending() && !restricted() && aligned())) return
    const box = event.currentTarget.getBoundingClientRect()

    if (!box.width || !box.height) return
    const x = ((event.clientX - box.left) * tree.width) / box.width
    const y = ((event.clientY - box.top) * tree.height) / box.height
    const pending = live.pendingPoint()

    // A second tap follows the visible outline, not the slot it left behind.
    const rect = previewRect()

    if (pending && rect && live.preview()) {
      if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) return cancelPoint()
    } else if (pending && Math.hypot(pending.x - x, pending.y - y) < 4) return cancelPoint()

    setUnverified(true)
    live.selectAt(x, y, event.shiftKey)
  }

  const liveScreen = createMemo<SceneCapture | undefined>(() => {
    const tree = live.tree()

    if (!tree?.cursor && !live.unavailable()) {
      const saved = switchPreview()
      const shown = displayedFrame()

      if (saved && shown?.image === saved.displayed.image && tree?.elements === saved.capture.shot.elements)
        return saved.capture
    }

    if (!aligned() || !tree) return

    return {
      udid: tree.udid,
      scene: scene(),
      revision: revision(),
      detail: "quick",
      at: tree.capturedAt,
      shot: {
        udid: tree.udid,
        width: tree.width,
        height: tree.height,
        hierarchyKind: tree.hierarchyKind,
        elements: tree.elements,
        get image() {
          return observed()?.()?.image ?? ""
        },
      },
    }
  })

  type Projection = { rect?: Pick<Component, "x" | "y" | "width" | "height"> }

  const [projection, setProjection] = createSignal<Projection>()
  // Motion invalidates the screen hit map even when the user picks another sidebar row.
  const [unverified, setUnverified] = createSignal(false)
  const restricted = () => !!live.pendingPoint() || unverified() || !!projection()

  const previewElement = createMemo(() => {
    const index = visibleSelection()

    return index === undefined ? undefined : live.tree()?.elements[index]
  })

  // Track the clicked pixels while AX is in flight. A patch without a measured
  // target is visual feedback only and never becomes a selection or crop.
  createKeyed(live.pendingPoint, (point) => {
    const tree = live.tree()
    const image = pixels()?.()

    if (!tree?.cursor || !image || image.currentSrc !== observed()?.()?.image || pendingRemoval()) return
    const width = Math.min(36, tree.width)
    const height = Math.min(36, tree.height)

    const rect = live.preview()?.rect ?? {
      x: Math.max(0, Math.min(point.x - width / 2, tree.width - width)),
      y: Math.max(0, Math.min(point.y - height / 2, tree.height - height)),
      width,
      height,
    }

    const tracker = createVisualTracker()
    const seeded = tracker.seed(image, tree, rect)
    let previous = image.currentSrc
    setPreviewRect(rect)
    onCleanup(() => {
      tracker.reset()
      setPreviewRect(undefined)
    })

    // The same image node is reused for successive decoded frames.
    createKeyed(
      () => observed()?.(),
      (picture) => {
        const next = pixels()?.()

        if (!next || next.currentSrc !== picture.image || previous === picture.image || !previewRect()) return
        previous = picture.image

        if (seeded) setPreviewRect(tracker.update(next, tree))
        else if (!tracker.unchanged(next, tree)) setPreviewRect(undefined)
      },
    )
  })

  createKeyed(live.confirmation, (proof) => {
    if (proof.cursor === live.tree()?.cursor && proof.picture === observed()?.()) setUnverified(false)
  })

  createKeyed(
    () => {
      const tree = live.tree()
      const element = liveElement()

      if (
        watching() &&
        visible() &&
        panel.visible() &&
        !frozen() &&
        !scrollPending() &&
        !draining() &&
        !live.checking() &&
        !live.unavailable() &&
        tree?.cursor &&
        element
      )
        return { tree, element, scene: scene(), revision: revision(), api: api(), session: props.session.id }
    },
    () => {
      const tracker = createVisualTracker()
      let previous: Picture | undefined
      let cursor: string | undefined
      let seeded = false
      let recovered = false
      let projected: Projection | undefined

      const show = (value: typeof projected) => {
        projected = value

        if (value) setUnverified(true)
        setProjection(value)
      }

      onCleanup(() => {
        tracker.reset()
        setProjection(undefined)
      })
      createKeyed(
        () => {
          const picture = observed()?.()
          const image = pixels()?.()
          const tree = live.tree()
          const element = liveElement()

          if (tree?.cursor && element && aligned() && picture && image?.currentSrc === picture.image)
            return { tree, element, picture, image, confirmation: live.confirmation() }
        },
        ({ picture, image, tree, element, confirmation }) => {
          if (previous && previous !== picture && !seeded && !projected) {
            previous = picture

            if (!tracker.unchanged(image, tree)) show({})
          }

          if (seeded && previous !== picture) {
            const rect = tracker.update(image, tree)
            previous = picture

            if (!rect) {
              seeded = false
              show({})
            } else if (
              projected ||
              rect.x !== element.x ||
              rect.y !== element.y ||
              rect.width !== element.width ||
              rect.height !== element.height
            )
              show({ rect })
          }

          const stable = confirmation?.picture === picture && confirmation.cursor === tree.cursor

          const timely = Math.abs((picture.capturedAt ?? NaN) - Date.parse(tree.capturedAt)) <= 50

          // A cached AX tree can precede the first decoded JPEG by seconds. Until
          // both refer to this display, its old hit boxes must not authorize actions.
          if (!cursor && !stable) {
            if (!projected) show({})

            if (timely) {
              // Nearby timestamps can start an advisory track while the screen moves.
              // Only a measured read bracketed by the same picture restores hit controls.
              cursor = tree.cursor
              previous = picture
              seeded = tracker.seed(image, tree, element)
              recovered = true
            }

            return
          }

          if (cursor === tree.cursor && !(projected && stable)) return

          if (!stable && !timely) return
          // A late AX result can still describe the old position. Keep the visual
          // estimate until geometry catches up or AX finishes a read on stationary pixels.
          const estimate = projected?.rect

          if (
            !stable &&
            estimate &&
            (Math.abs(estimate.x - element.x) > 1 ||
              Math.abs(estimate.y - element.y) > 1 ||
              estimate.width !== element.width ||
              estimate.height !== element.height)
          )
            return

          if (projected && !estimate && !stable) {
            // One new AX measurement can guide a search for the original appearance
            // after an occlusion. Its result may draw an outline but cannot authorize input.
            cursor = tree.cursor
            const rect = tracker.reacquire(image, tree, element)

            if (rect) {
              previous = picture
              seeded = true
              recovered = true
              show({ rect })
            }

            return
          }

          if (recovered && !stable) return
          recovered = false

          if (projected) setUnverified(false)
          cursor = tree.cursor
          previous = picture
          seeded = tracker.seed(image, tree, element)
          show(undefined)
        },
      )
    },
    {
      equals: (a, b) =>
        a.tree.udid === b.tree.udid &&
        (a.tree === b.tree || !conflictingApplications(a.tree, b.tree)) &&
        a.tree.width === b.tree.width &&
        a.tree.height === b.tree.height &&
        a.element.label === b.element.label &&
        a.element.identifier === b.element.identifier &&
        a.element.role === b.element.role &&
        a.element.path?.join("/") === b.element.path?.join("/") &&
        a.scene === b.scene &&
        a.revision === b.revision &&
        a.api === b.api &&
        a.session === b.session,
    },
  )

  function closeLiveReview() {
    liveRequest?.abort()
    liveRequest = undefined
    setLiveReview(undefined)
    setLiveEvidence(undefined)
    setLivePreview(undefined)
    setLiveReviewLoading(false)
    setLiveReviewError("")
  }

  createKeyed(
    () =>
      watching() &&
      !!deviceId() && {
        api: api(),
        session: props.session.id,
        device: deviceId(),
        scene: scene(),
        revision: revision(),
      },
    () =>
      onCleanup(() => {
        closeLiveReview()
        setUnverified(false)
      }),
    {
      equals: (a, b) =>
        a.api === b.api &&
        a.session === b.session &&
        a.device === b.device &&
        a.scene === b.scene &&
        a.revision === b.revision,
    },
  )

  function commentCrop(capture: SceneCapture, index?: number) {
    if (index === undefined || view3D() || (!capture.native && !pins().length)) return
    const selected = resolvePins(capture.shot, capture)

    if (!capture.native) {
      const visible = accessibilityVisibleRects(capture.shot)
      const primary = visible.get(index)

      if (!primary) return

      const peers = Array.from(selected.keys()).flatMap((key) => {
        const element = visible.get(key)

        return key !== index && element ? [{ element }] : []
      })

      return thumbnail(capture.shot, primary, undefined, peers)
    }

    const targets = screenTargets(capture)
    const primary = targets.find((target) => target.index === index)

    if (!primary) return
    const peers = targets.filter((target) => target.index !== index && selected.has(target.index))

    return thumbnail(capture.shot, primary.element, primary.polygon, peers)
  }

  async function reviewLive(original: Component, point: CommentAnchor, selected?: number) {
    const origin = liveScreen()
    const displayed = observed()?.()

    if (!origin || !displayed || liveReview() || restricted()) return

    if (selected !== undefined && origin.shot.elements[selected] !== original) return
    closeLiveReview()
    const controller = new AbortController()
    liveRequest = controller

    const pressed = {
      ...origin,
      at: new Date(displayed.capturedAt ?? Date.now()).toISOString(),
      shot: {
        ...origin.shot,
        image: displayed.image,
        elements: selected === undefined ? [] : origin.shot.elements,
      },
    }

    batch(() => {
      setLiveReviewLoading(true)
      setLiveReview({
        capture: pressed,
        element: original,
        index: selected,
        point,
      })
    })

    try {
      const preview = (commentCrop(pressed, selected) ?? thumbnail(pressed.shot, original)).then((image) => {
        if (!controller.signal.aborted) setLivePreview(image)
      })
      // Identified elements can match across projections. Anonymous elements require the original AX path.

      const detail = original.identifier || origin.shot.hierarchyKind !== "accessibility" ? "full" : "quick"

      const [, shot] = await Promise.all([
        preview,
        selected === undefined ? undefined : capture(api(), origin.udid, controller.signal, detail, "foreground"),
      ])

      if (controller.signal.aborted) return

      if (!shot) return
      const index = matchingElement(shot, elementLocator(pressed.shot, original))
      const element = index === undefined ? undefined : shot.elements[index]
      const orientation = pressed.shot.elements[0]?.attributes?.interfaceOrientation
      const nextOrientation = shot.elements[0]?.attributes?.interfaceOrientation
      const now = liveScreen()

      if (
        ("udid" in shot && shot.udid !== origin.udid) ||
        (now && now.udid !== origin.udid) ||
        pressed.shot.width !== shot.width ||
        pressed.shot.height !== shot.height ||
        (now && (now.shot.width !== pressed.shot.width || now.shot.height !== pressed.shot.height)) ||
        conflictingApplications(pressed.shot, shot) ||
        (orientation && nextOrientation && orientation !== nextOrientation)
      )
        throw new Error(ctx.t("liveReviewChanged"))

      // A fresh projection can omit or recycle the pressed row. Keep the original pixels and AX facts.
      if (
        !now ||
        !element ||
        element.label !== original.label ||
        element.role !== original.role ||
        element.x !== original.x ||
        element.y !== original.y ||
        element.width !== original.width ||
        element.height !== original.height
      )
        return
      setLiveEvidence({ capture: { ...pressed, detail, shot }, element, index })
    } catch (cause) {
      if (!controller.signal.aborted) setLiveReviewError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (!controller.signal.aborted) setLiveReviewLoading(false)
    }
  }

  function pickLive(index: number) {
    if (live.unavailable() || (live.checking() && !liveScreen())) return
    const tree = live.tree()
    const picture = observed()?.()
    const proof = live.confirmation()

    const verify = !!tree?.cursor && !!picture && !(proof?.picture === picture && proof.cursor === tree.cursor)

    retainSidebar(undefined)

    if (verify) setUnverified(true)
    live.select(index, verify)

    if (side() === "hierarchy") closeSide()
  }

  let captureSelection: { udid: string; scene: number; locator: ElementLocator } | undefined

  const bundleId = createMemo(() => {
    const udid = deviceId()

    if (!udid) return
    const manual = requestedApp()

    return manual?.udid === udid ? manual.value : ctx.stores.bundles(props.session).value?.[udid]
  })

  const layers = createLatest(
    () => {
      const udid = deviceId()
      const bundle = bundleId()

      if (!inspect() || !view3D() || !panel.visible() || !visible() || !udid || !bundle) return

      return {
        udid,
        bundle,
        epoch: scene(),
        revision: revision(),
        request: layerRevision(),
      }
    },
    async (key, signal) => {
      const saved = resume.layers

      if (
        saved &&
        saved.request === key.request &&
        saved.capture.udid === key.udid &&
        saved.capture.scene === key.epoch &&
        saved.capture.revision === key.revision &&
        saved.capture.native?.scene.bundleId === key.bundle &&
        performance.now() - saved.received < freshFor
      )
        return saved.capture

      const data = await api()
        .viewScene({ sessionID: props.session.id, udid: key.udid, bundleId: key.bundle }, { signal })
        .catch((error) => {
          if (!signal.aborted) {
            resume.layers = undefined
            setLastLayers(undefined)
          }

          throw error
        })

      if (data.bundleId !== key.bundle) throw new Error("Simulator returned a different application")
      const snapshot = resume.capture
      const runtime = snapshot?.udid === key.udid ? snapshot.shot.runtime : undefined
      const result = captureLayers(data, key.udid, key.epoch, key.revision, runtime)

      if (!signal.aborted) {
        resume.layers = { capture: result, received: performance.now(), request: key.request }
        setLastLayers(result)
        const bundles = ctx.stores.bundles(props.session)

        if (bundles.value?.[key.udid] !== key.bundle)
          await bundles.update((items) => {
            items[key.udid] = key.bundle
          })
      }

      return result
    },
  )

  async function readScreenHierarchy(
    base: NonNullable<SimulatorResume["capture"]>,
    foreground: NonNullable<ReturnType<typeof measuredForeground>>,
    signal: AbortSignal,
  ) {
    const data = await api()
      .viewScene(
        { sessionID: props.session.id, udid: base.udid, bundleId: foreground.bundleId, includeTextures: false },
        { signal },
      )
      .catch(() => undefined)

    signal.throwIfAborted()

    const compatible =
      data &&
      data.nodes.length > 0 &&
      data.bundleId === foreground.bundleId &&
      data.screen.width === base.shot.width &&
      data.screen.height === base.shot.height &&
      (!foreground.orientation ||
        !data.screen.interfaceOrientation ||
        foreground.orientation === data.screen.interfaceOrientation)

    return compatible
      ? captureLayers(data, base.udid, base.scene, base.revision, base.shot.runtime, base.shot.image)
      : undefined
  }

  const frame = createLatest(
    () => {
      const udid = deviceId()

      if (
        !inspect() ||
        swiping() ||
        draining() ||
        !livePreference().value ||
        packet() ||
        watching() ||
        !panel.visible() ||
        !visible() ||
        !udid
      )
        return

      // An instrumented 3D scene supplies its own tree. Only capture the 2D fallback if the SDK request fails.
      if (view3D() && bundleId() && !layers.error) return

      return { api: api(), udid, revision: revision(), scene: scene(), detail: detail(), scrollUpdate: scrollUpdate() }
    },
    async (key, signal) => {
      const cache = resume.capture

      if (
        cache &&
        cache !== obsoleteCapture() &&
        resume.received !== undefined &&
        performance.now() - resume.received < freshFor &&
        cache.udid === key.udid &&
        cache.scene === key.scene &&
        cache.revision === key.revision &&
        cache.detail === key.detail
      )
        return cache
      const read = () => capture(key.api, key.udid, signal, key.detail)

      const scrolled = resume.scrolledDevice === key.udid && !view3D()
      const shot = scrolled ? await settledCapture(read, signal) : await read()

      // Keep the previous surface painted until the image paired with the new hit targets can paint.
      if (!signal.aborted && !view3D() && (displayedFrame?.() || savedPair() || scrolled)) {
        const image = new Image()
        image.src = shot.image
        await image.decode()
      }

      const base = {
        udid: key.udid,
        scene: key.scene,
        revision: key.revision,
        detail: key.detail,
        afterScroll: scrolled,
        shot,
        at: new Date().toISOString(),
      }

      if (!signal.aborted) {
        resume.screenHierarchy = undefined
        resume.capture = base
        resume.received = performance.now()

        if (scrolled) resume.scrolledDevice = undefined
      }

      return base
    },
  )

  const sameDevice = () => {
    // Each response replaces the whole capture, so track that replacement once for the hierarchy.
    const shot = unwrap(frame.latest) ?? resume.capture

    return shot !== obsoleteCapture() && shot?.udid === deviceId() ? shot : undefined
  }

  createKeyed(sameDevice, (base) => {
    // A completed full tree is also useful negative discovery evidence.
    // Existing AX-only sessions should not take a second quick shot just to look for a bundle.
    if (base.detail === "full") identityProbe = { udid: base.udid, session: props.session, probe: foregroundRevision() }

    observeForeground(base.udid, base.shot)

    if (base.scene === scene() && base.revision === revision()) finishNativeReturn()
  })

  const sdkCapture = createMemo((previous: SceneCapture | undefined): SceneCapture | undefined => {
    const next = packet()
    const udid = deviceId()

    if (!next || !udid || !inspect() || view3D()) return
    const pinned = previous?.native?.scene

    if (
      !liveMode() &&
      !scrollPending() &&
      previous &&
      previous.udid === udid &&
      previous.scene === scene() &&
      previous.revision === revision() &&
      pinned &&
      pinned.bundleId === next.bundleId &&
      pinned.buildId === next.buildId &&
      pinned.runtimeSessionId === next.runtimeSessionId &&
      pinned.screen.width === next.screen.width &&
      pinned.screen.height === next.screen.height &&
      pinned.screen.interfaceOrientation === next.screen.interfaceOrientation
    )
      return previous

    return packetCapture(next, udid, scene(), revision())
  })

  const screenLayers = createLatest(
    () => {
      const base = sameDevice()

      if (
        !inspect() ||
        swiping() ||
        draining() ||
        view3D() ||
        packet() ||
        watching() ||
        !panel.visible() ||
        !visible() ||
        frame.loading ||
        frame.error ||
        !base ||
        base.scene !== scene() ||
        base.revision !== revision() ||
        detail() !== "full" ||
        base.detail !== "full" ||
        base.shot.hierarchyKind === "accessibility"
      )
        return
      const foreground = measuredForeground(base.shot)

      if (foreground) return { base, foreground }
    },
    async ({ base, foreground }, signal) => {
      const cached = resume.screenHierarchy

      if (cached?.base === base) return cached

      const metadata = () => readScreenHierarchy(base, foreground, signal)

      const layers = base.afterScroll
        ? await confirmedMetadata(base.shot, metadata, () => capture(api(), base.udid, signal, base.detail), signal)
        : await metadata()

      const result = {
        base,
        capture: base.afterScroll && layers && conflictingCells(base.shot, layers.shot) ? undefined : layers,
      }

      if (resume.capture === base) resume.screenHierarchy = result

      return result
    },
  )

  const current = createMemo<SceneCapture | undefined>(() => {
    if (draining() || returningPair()) return
    const candidate = lastLayers()

    const native =
      view3D() &&
      !layers.error &&
      candidate?.native?.scene.bundleId === bundleId() &&
      candidate?.udid === deviceId() &&
      candidate?.scene === scene()
        ? candidate
        : undefined

    const base = sameDevice()
    const paired = unwrap(screenLayers.latest)

    const screen =
      !view3D() &&
      detail() === "full" &&
      !frame.error &&
      !screenLayers.error &&
      paired &&
      paired.base === base &&
      // Keep an explicitly selected accessibility target until the user releases it.
      picked()?.capture !== base &&
      paired.base.revision === revision()
        ? paired.capture
        : undefined

    const shot =
      frozen() ?? native ?? sdkCapture() ?? screen ?? (base?.scene === scene() ? base : switchPreview()?.capture)

    return inspect() && !watching() && shot?.scene === scene() && shot.udid === device()?.udid ? shot : undefined
  })

  createKeyed(current, (capture) => {
    // Save the presented frame, including a pinned Capture, without retaining its DOM or enabling its hit targets.
    const next = packet()

    if (next && capture.presented === next.bitmap) {
      const { buildId, runtimeSessionId, sequence, cursor } = next
      resume.previous = undefined
      resume.paired = {
        ...capture,
        presented: undefined,
        presentationClips: undefined,
        publication: { buildId, runtimeSessionId, sequence, cursor },
      }
    }
  })

  const rows = createMemo(() => {
    const shot = current()

    return view3D() && shot ? debuggerRows(shot) : []
  })

  const nativeIndex = createMemo(() => {
    const now = current()
    const saved = nativeSelection()

    if (now?.native && saved?.udid === now.udid && saved.scene === now.scene) return relocateLayer(saved.target, now)
  })

  const selection = createMemo(() => {
    const now = current()
    const before = picked()

    if (now?.native && now !== before?.capture) {
      const index = nativeIndex()
      const element = index === undefined ? undefined : now.shot.elements[index]

      if (
        before &&
        element &&
        (before.element.label !== element.label ||
          before.element.identifier !== element.identifier ||
          before.element.role !== element.role)
      )
        return

      return element && { capture: now, index, element }
    }

    if (!now || !before || now.udid !== before.capture.udid || now.scene !== before.capture.scene) return

    if (now === before.capture) return before

    if (before.capture.native) return

    if (before.index === undefined) return
    const index = matchingElement(now.shot, elementLocator(before.capture.shot, before.element))

    if (index !== undefined) return { capture: now, index, element: now.shot.elements[index] }
  })

  const metadataRow = createMemo(() => {
    const capture = current()
    const index = nativeIndex()

    if (!capture?.native || index === undefined || capture.shot.elements[index]) return
    const layer = capture.native.layers[index]
    const view = selectedLayer(capture, index)

    if (view?.kind === "sdk") return { capture, index, layer, view }
  })

  const selectedIndex = () => selection()?.index ?? metadataRow()?.index

  const properties = createMemo(() => {
    const metadata = metadataRow()

    if (metadata)
      return {
        capture: metadata.capture,
        index: metadata.index,
        title: metadata.layer.label || metadata.layer.identifier || metadata.layer.className,
        identifier: metadata.layer.identifier ?? "",
        target: { viewHierarchy: metadata.view },
      }

    if (watching()) {
      const pin = liveReview()

      if (!pin) return
      // Keep the editor mounted while the on-demand capture verifies its target and full path.

      return {
        get capture() {
          return liveEvidence()?.capture ?? pin.capture
        },
        get index() {
          return liveEvidence()?.index ?? pin.index
        },
        title: title(pin),
        identifier: pin.element.identifier,
        target: {
          get element() {
            return liveEvidence()?.element ?? pin.element
          },
        },
      }
    }

    const row = selection()

    if (!row) return

    return {
      capture: row.capture,
      index: row.index,
      title: title(row),
      identifier: row.element.identifier,
      target: {
        element: row.element,
        viewHierarchy:
          (view3D() || row.capture.native) && row.index !== undefined
            ? selectedLayer(row.capture, row.index)
            : undefined,
      },
    }
  })

  createKeyed(
    () => !frame.loading && !frame.error && !frozen() && current(),
    (now) => {
      if (captureSelection && !now.native) {
        const request = captureSelection
        captureSelection = undefined

        if (now.udid === request.udid && now.scene === request.scene) {
          const index = matchingElement(now.shot, request.locator)

          if (index !== undefined) rememberSelection(now, index)
        }
      }

      const before = picked()

      if (before?.index === undefined || before.capture === now || before.capture.native || now.native) return
      const index = selection()?.index

      if (index === undefined) clearSelection()
      else rememberSelection(now, index)
    },
  )

  let readMeasurements: (() => ReviewMeasurements) | undefined

  function inspectSidebar(saved?: SceneCapture) {
    const capture = saved ?? current()
    const watch = !saved && watching()
    const tree = watch ? live.tree() : capture?.shot

    if (!tree) return
    const selection = nativeSelection()

    const index = saved
      ? selection && relocateLayer(selection.target, saved)
      : watch
        ? live.selected()
        : selectedIndex()

    const element = index === undefined ? undefined : tree.elements[index]
    const row = saved ? undefined : properties()
    const nativeTarget = capture && index !== undefined && capture.native ? selectedLayer(capture, index) : undefined

    return {
      elements: capture?.native?.navigator ?? tree.elements,
      hierarchy: resume.hierarchy,
      native: !!capture?.native,
      live: watch,
      index,
      locator: element && elementLocator(tree, element),
      nativeTarget,
      measurements: saved ? undefined : readMeasurements?.(),
      runtime: capture?.shot.runtime,
      element,
      title: row?.title ?? (element && (element.label || element.identifier || element.role || ctx.t("element"))),
      identifier: row?.identifier ?? element?.identifier,
      capturedAt: capture?.at ?? live.tree()?.capturedAt,
      udid: deviceId(),
      api: api(),
      session: props.session.id,
      revision: revision(),
    }
  }

  const [sidebar, retainSidebar] = createSignal<NonNullable<ReturnType<typeof inspectSidebar>> & { scene: number }>()

  const scopedSidebar = () => {
    const saved = sidebar()

    if (
      saved &&
      saved.udid === deviceId() &&
      saved.session === props.session.id &&
      saved.api === api() &&
      saved.scene === scene() &&
      saved.revision === revision()
    )
      return saved
  }

  const historical = createMemo(() => {
    const saved = returningPair()

    return saved ? inspectSidebar(saved) : (!inspect() && scopedSidebar()) || undefined
  })

  // Older tabs have only a passive sidebar, never a capture or an input target.
  const passiveTree = createMemo(() => {
    const last = resume.lastFrame

    if (!last?.tree || !inspect() || view3D() || historical() || current() || (watching() && live.tree())) return

    if (last.udid === deviceId() && last.scene === scene() && last.revision === revision()) return last.tree
  })

  const hierarchyMemory = createMemo<HierarchyMemory>(() => {
    if (passiveTree() && resume.hierarchy) return resume.hierarchy
    const retained = historical()?.hierarchy

    if (retained) return retained
    const capture = current()
    const native = capture?.native?.scene
    const tree = watching() ? live.tree() : capture?.shot
    const root = tree?.elements[0]
    const app = root?.path?.length === 0 && root.role.endsWith("Application") ? root : undefined

    const scope = JSON.stringify([
      deviceId(),
      scene(),
      watching(),
      tree?.hierarchyKind,
      native?.runtimeSessionId,
      native?.bundleId,
      app?.attributes?.bundleIdentifier,
      app?.attributes?.pid,
      app?.identifier,
      app?.label,
    ])

    if (historical() || !tree) return { scope }

    return resume.hierarchy?.scope === scope ? resume.hierarchy : (resume.hierarchy = { scope })
  })

  createKeyed(
    () => {
      const saved = scopedSidebar()

      if (!inspect() || !saved || draining()) return
      const capture = current()

      const tree = watching()
        ? !live.checking() && !live.unavailable() && live.tree()
        : !frame.loading && !frame.error && capture?.shot

      if (!tree || (saved.nativeTarget && !watching() && screenLayers.loading && !capture?.native)) return

      return { saved, tree, capture }
    },
    ({ saved, tree, capture }) => {
      retainSidebar(undefined)

      if (saved.nativeTarget) {
        if (!capture?.native) return
        const index = relocateLayer(saved.nativeTarget, capture)
        const layer = index === undefined ? undefined : capture.native.layers[index]

        if (layer && index !== undefined && (layer.label || layer.identifier || layer.className) === saved.title)
          rememberSelection(capture, index)

        return
      }

      // matchingElement compares the measured application, including bundle and PID, before accepting a locator.
      if (!saved.locator) return
      const index = matchingElement(tree, saved.locator)
      const element = index === undefined ? undefined : tree.elements[index]

      if (
        index === undefined ||
        !element ||
        element.role !== saved.locator.role ||
        element.label !== saved.locator.label
      )
        return

      if (watching()) live.select(index)
      else if (capture && !capture.native) rememberSelection(capture, index)
    },
  )

  const pendingNotes = createMemo(() =>
    props.screen.composer.notes(ctx.id).flatMap((card) => {
      const draft = IosReview.composerDraft(card)

      return draft ? [draft] : []
    }),
  )

  const [sendingAction, setSendingAction] = createSignal(false)
  let actionRequest: AbortController | undefined

  const actionTarget = createMemo(() => {
    if (
      !inspect() ||
      view3D() ||
      !visible() ||
      !panel.visible() ||
      frozen() ||
      anchor() ||
      liveReview() ||
      draining() ||
      returningPair()
    )
      return

    const source = watching()
      ? liveScreen()
      : sdkCapture() || ((!frame.loading || current() === switchPreview()?.capture) && !frame.error && current())

    const index = watching() ? live.selected() : selectedIndex()

    if (
      restricted() ||
      !source ||
      source.revision !== revision() ||
      index === undefined ||
      !source.shot.elements[index]
    )
      return

    return { source, index, watch: watching() }
  })

  type ActionTarget = NonNullable<ReturnType<typeof actionTarget>>

  function sameActionTarget(a: ActionTarget, b: ActionTarget) {
    if (a === b) return true
    const first = a.source
    const second = b.source
    const old = first.shot.elements[a.index]
    const row = second.shot.elements[b.index]

    if (first.presented && second.presented && first.native && second.native) {
      const left = first.native.layers[a.index]
      const right = second.native.layers[b.index]

      return (
        first.udid === second.udid &&
        first.scene === second.scene &&
        first.revision === second.revision &&
        first.native.scene.runtimeSessionId === second.native.scene.runtimeSessionId &&
        first.native.scene.buildId === second.native.scene.buildId &&
        first.native.scene.bundleId === second.native.scene.bundleId &&
        first.native.scene.screen.interfaceOrientation === second.native.scene.screen.interfaceOrientation &&
        first.shot.width === second.shot.width &&
        first.shot.height === second.shot.height &&
        left.instanceId === right.instanceId &&
        left.path.join("/") === right.path.join("/") &&
        old.role === row.role &&
        old.identifier === row.identifier &&
        old.label === row.label &&
        old.x === row.x &&
        old.y === row.y &&
        old.width === row.width &&
        old.height === row.height &&
        left.quad?.every((pt, i) => pt.x === right.quad?.[i]?.x && pt.y === right.quad[i].y) === true
      )
    }

    return (
      a.watch &&
      b.watch &&
      first.udid === second.udid &&
      first.scene === second.scene &&
      first.revision === second.revision &&
      first.shot.width === second.shot.width &&
      first.shot.height === second.shot.height &&
      old.identifier === row.identifier &&
      old.role === row.role &&
      old.label === row.label &&
      old.path !== undefined &&
      old.path.join("/") === row.path?.join("/") &&
      !conflictingApplications(first.shot, second.shot)
    )
  }

  createKeyed(actionTarget, () => onCleanup(() => actionRequest?.abort()), { equals: sameActionTarget })
  onCleanup(() => actionRequest?.abort())

  async function clickSelected() {
    const pressed = actionTarget()

    if (!pressed || sendingAction() || scrollPending()) return
    const { source, index } = pressed
    const original = source.shot.elements[index]
    const client = api()
    const session = props.session.id
    const controller = new AbortController()
    const signal = controller.signal
    actionRequest = controller
    setSendingAction(true)
    let refreshNeeded = false

    const valid = () => {
      const active = actionTarget()

      return (
        !signal.aborted &&
        active &&
        sameActionTarget(pressed, active) &&
        client === api() &&
        session === props.session.id
      )
    }

    try {
      const shot = await capture(
        client,
        source.udid,
        signal,
        source.shot.hierarchyKind === "accessibility" ? "quick" : "full",
        "foreground",
      )

      if (!valid()) return
      refreshNeeded = true
      const base = { ...source, native: undefined, shot }
      const changed = () => new Error(ctx.t("gestureChanged"))

      const before = source.native
        ? source.native.scene.screen.interfaceOrientation
        : source.shot.elements[0]?.attributes?.interfaceOrientation

      const after = shot.elements[0]?.attributes?.interfaceOrientation

      if (
        ("udid" in shot && shot.udid !== source.udid) ||
        source.shot.width !== shot.width ||
        source.shot.height !== shot.height ||
        (before && after && before !== after) ||
        conflictingApplications(source.shot, shot)
      )
        throw changed()
      let next: SceneCapture = base
      let match: number | undefined

      if (source.native) {
        const target = selectedLayer(source, index)
        const foreground = measuredForeground(shot)

        if (!target || !foreground || foreground.bundleId !== source.native.scene.bundleId) throw changed()
        const result = await readScreenHierarchy(base, foreground, signal)

        if (!valid()) return

        if (!result) throw changed()
        next = result
        match = relocateLayer(target, next)

        if (match === undefined || !next.shot.elements[match]) throw changed()
        const confirmed = await capture(client, source.udid, signal, "full", "foreground")

        if (!valid()) return

        if (
          ("udid" in confirmed && confirmed.udid !== source.udid) ||
          conflictingApplications(shot, confirmed) ||
          !sameTargetGeometry(shot, confirmed)
        )
          throw changed()

        if (confirmed.image !== shot.image) {
          const region = next.shot.elements[match]
          const [before, after] = await Promise.all([thumbnail(shot, region), thumbnail(confirmed, region)])

          if (!before || before !== after) throw changed()
        }
      } else {
        match = matchingElement(shot, elementLocator(source.shot, original))
      }

      const element = match === undefined ? undefined : next.shot.elements[match]

      if (
        match === undefined ||
        !element ||
        element.label !== original.label ||
        element.role !== original.role ||
        element.identifier !== original.identifier
      )
        throw changed()
      const pairedPoint = source.presented ? inspectTap(source, index) : undefined

      if (
        source.presented &&
        (!pairedPoint ||
          element.x !== original.x ||
          element.y !== original.y ||
          element.width !== original.width ||
          element.height !== original.height)
      )
        throw changed()

      const action = inspectTap(next, match, pairedPoint)

      if (!action) throw changed()

      if (valid()) await client.action({ udid: source.udid, action }, { signal })
    } catch (error) {
      if (valid())
        ctx.toast.show({ title: error instanceof Error ? error.message : ctx.t("gestureChanged"), variant: "error" })
    } finally {
      const reload = refreshNeeded && valid()
      actionRequest = undefined
      setSendingAction(false)

      if (reload) {
        const saved = inspectSidebar()
        batch(() => {
          if (source.presented) sdkFrames.invalidate()
          clearSelection()
          changeScene((v) => v + 1)
          refresh((v) => v + 1)
          retainSidebar(saved && { ...saved, scene: scene(), revision: revision() })
        })
      }
    }
  }

  let keyboardSurface: HTMLDivElement | undefined
  let pointer: { x: number; y: number } | undefined

  let scrollSession:
    | {
        controller: AbortController
        width: number
        height: number
        capture: SceneCapture
        origin: { x: number; y: number }
      }
    | undefined

  let scrollInput: ReturnType<typeof inspectScrollInput> | undefined
  const scrollTargets = ".sim-center,.sim-stage,.sim-screen,.sim-inspection-overlay,.sim-hit"

  function matchesScrollSurface(viewport: { width: number; height: number }) {
    const image = keyboardSurface?.querySelector<HTMLImageElement>(".sim-screen > img")

    return (
      !!image?.complete &&
      image.naturalWidth > 0 &&
      Math.abs(image.naturalWidth * viewport.height - image.naturalHeight * viewport.width) <=
        Math.max(viewport.width, viewport.height)
    )
  }

  const keyboardScope = createMemo(() =>
    inspect() &&
    !returningPair() &&
    !view3D() &&
    !draining() &&
    !drawing() &&
    !frozen() &&
    !anchor() &&
    !liveReview() &&
    visible() &&
    panel.visible() &&
    deviceId()
      ? {
          api: api(),
          udid: deviceId()!,
          session: props.session.id,
          scene: scene(),
          revision: revision(),
          watch: liveMode(),
        }
      : undefined,
  )

  createKeyed(keyboardScope, (scope) => {
    const controller = new AbortController()

    const input = inspectScrollInput(scope.api, scope.udid, controller.signal, matchesScrollSurface, (size, swipe) => {
      if (scope.watch && !packet())
        setScrollLane(() =>
          createScrollLaneEvidence(swipe.fromX / size.width, swipe.fromY / size.height, swipe.fromX !== swipe.toX),
        )
    })

    scrollInput = input

    // A keyboard calibration captures a full-size JPEG. Avoid competing with
    // live viewing until there is a measured surface for arrow navigation.
    if (window.matchMedia("(pointer: fine)").matches) {
      createKeyed(
        () => !!(sdkCapture() ?? (scope.watch ? liveScreen() : current())),
        () => input.warm(),
      )
    }

    window.addEventListener("keyup", (event) => input.release(event.key), { capture: true, signal: controller.signal })
    window.addEventListener("blur", input.cancel, { signal: controller.signal })
    window.addEventListener("pagehide", input.cancel, { signal: controller.signal })
    onCleanup(() => {
      controller.abort()
      scrollInput = undefined
      scrollSession?.controller.abort()
      scrollSession = undefined
      setSwiping(false)
      pointer = undefined
      setAwaitingScroll(undefined)
      setScrollPending(false)
      setScrollPicture(undefined)
      setScrollLane(undefined)
    })
  })

  function trackPointer(event: PointerEvent) {
    const screen = event.target instanceof Element && event.target.closest(".sim-screen")

    if (!screen) {
      pointer = undefined

      return
    }

    const rect = screen.getBoundingClientRect()
    pointer = { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height }
  }

  async function scrollWithKey(event: KeyboardEvent) {
    const scope = keyboardScope()

    if (
      !scope ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !(event.target instanceof HTMLElement) ||
      !event.target.matches(scrollTargets)
    )
      return

    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()

    if (sendingAction() || !scrollInput || (event.repeat && swiping())) return
    // Once this viewport is calibrated, subsequent steps use its dimensions while AX catches up.
    const source = sdkCapture() ?? (scope.watch ? liveScreen() : current())

    if (
      !scrollSession &&
      (!source ||
        (!scope.watch &&
          source !== sdkCapture() &&
          ((frame.loading && source !== switchPreview()?.capture) || frame.error)))
    )
      return

    const point = pointer ?? { x: 0.5, y: 0.5 }

    const capture = source ?? scrollSession?.capture

    if (!capture) return
    const { width, height } = capture.shot
    const viewport = scrollSession ?? { controller: new AbortController(), width, height, capture, origin: point }

    if (viewport.width !== width || viewport.height !== height || !matchesScrollSurface(viewport)) return
    const requested = keyboardSwipe(event.key, point.x, point.y, width, height)
    // During a pending AX read, moving the pointer may select another previously measured scrollport.
    const retargeted = !source && (viewport.origin.x !== point.x || viewport.origin.y !== point.y)
    const action = requested && guardKeyboardSwipe(capture, requested, retargeted)

    if (!action) return
    keyboardSurface?.focus({ preventScroll: true })
    const drained = scrollInput.press(event.key, viewport, action, event.repeat)

    if (!drained || swiping()) return
    scrollSession = viewport
    scrollPacket = packet()
    requestInspection(undefined)
    const signal = viewport.controller.signal
    resume.scrolledDevice = scope.udid
    resume.received = undefined
    batch(() => {
      setAwaitingScroll(undefined)
      setScrollPending(true)
      setSwiping(true)
    })

    try {
      await drained
    } catch (error) {
      if (!signal.aborted) ctx.toast.show({ title: String(error), variant: "error" })
    } finally {
      if (keyboardScope() === scope && !signal.aborted) {
        batch(() => {
          if (scrollPacket || packet()) sdkFrames.invalidate()
          setAwaitingScroll(scrollUpdate() + 1)
          updateScroll((n) => n + 1)
          setSwiping(false)
        })
      }
    }
  }

  // If AX fails, fetch the post-gesture frame once even when the error beat the image stream.
  createKeyed(
    () => {
      const scope = keyboardScope()

      return scrollPending() && scope && !scope.watch ? { scope, once: !!frame.error } : undefined
    },
    ({ scope, once }) => {
      const viewport = scrollSession

      if (!viewport) return

      const controller = new AbortController()
      onCleanup(() => controller.abort())
      void paintScroll(scope, controller.signal, viewport.width, viewport.height, once)
    },
  )

  async function paintScroll(
    scope: NonNullable<ReturnType<typeof keyboardScope>>,
    signal: AbortSignal,
    width: number,
    height: number,
    once: boolean,
  ) {
    let after: string | undefined
    const query = { udid: scope.udid, visualOnly: true }
    let feed = once ? undefined : nativeVideo(scope.api, query, signal)

    try {
      while (!signal.aborted && keyboardScope() === scope) {
        const nextFrameAt = performance.now() + 1000 / 30

        const item = await feed?.take(signal, scrollPicture()).catch(() => {
          feed?.close()
          feed = undefined
        })

        if (signal.aborted) return
        const next = item?.update ?? (await scope.api.liveFrame({ ...query, after }, { signal }))

        if (signal.aborted || !next.cursor) return

        if (
          next.kind === "frame" &&
          next.image !== scrollPicture() &&
          next.image.startsWith("data:image/jpeg;base64,") &&
          Math.abs(next.pixelWidth * height - next.pixelHeight * width) <= Math.max(width, height)
        ) {
          if (!item) {
            const image = new Image()
            image.src = next.image
            await image.decode()

            if (image.naturalWidth !== next.pixelWidth || image.naturalHeight !== next.pixelHeight) return
          }

          if (!signal.aborted) setScrollPicture(next.image)
        }

        if (once) return
        after = next.cursor
        const remaining = nextFrameAt - performance.now()

        if (!feed && remaining > 0 && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, remaining))
      }
    } catch {
      // The paired inspection screenshot replaces the last painted frame if streaming is unavailable.
    } finally {
      feed?.close()
    }
  }

  // Live's hierarchy and JPEG feeds are independent. Check the displayed image against a fresh
  // frame head before publishing hit boxes; stationary views can legitimately have the same bytes.
  const postScrollFrame = createLatest(
    () => {
      const scope = keyboardScope()
      const update = awaitingScroll()

      return scope?.watch && update !== undefined ? { scope, update } : undefined
    },
    async ({ scope, update }, signal) => {
      const head = await scope.api.liveFrame(
        { udid: scope.udid, visualOnly: true },
        { signal, headers: { Priority: "u=1" } },
      )

      if (head.kind === "frame") return { update, image: head.image, capturedAt: Date.parse(head.capturedAt) }
    },
  )

  createKeyed(
    () => {
      const expected = awaitingScroll()

      if (swiping() || !scrollPending() || expected === undefined) return false

      const next = packet()

      if (next && next !== scrollPacket && sdkCapture()) return true

      if (watching()) {
        const head = postScrollFrame.latest
        const shown = observed()?.()

        return (
          live.settledUpdate() === expected &&
          (!scrollLane() || (!!laneStamp() && live.settledLane() === laneStamp())) &&
          head?.update === expected &&
          !!shown &&
          (shown.image === head.image || (shown.capturedAt ?? -Infinity) > head.capturedAt)
        )
      }

      return (
        !frame.loading && !frame.error && resume.scrolledDevice === undefined && unwrap(frame.latest) === resume.capture
      )
    },
    (ready) => {
      if (ready) finishScroll()
    },
  )

  function finishScroll() {
    scrollSession?.controller.abort()
    scrollSession = undefined
    setAwaitingScroll(undefined)
    setScrollPending(false)
    setScrollPicture(undefined)
    setScrollLane(undefined)
  }

  function InspectActions(actionProps: { children: JSX.Element }) {
    const tap = createMemo(() => {
      const target = actionTarget()

      return target && inspectTap(target.source, target.index)
    })

    return (
      <div class="sim-selection-actions">
        {actionProps.children}
        <Show when={inspect() && !view3D() && !liveReview()}>
          <IconButton
            variant="ghost"
            aria-label={ctx.t("clickSelected")}
            title={ctx.t("clickSelected")}
            disabled={scrollPending() || sendingAction() || !tap()}
            onClick={() => void clickSelected()}
            icon={<ctx.ui.Icon name="select-element" />}
          />
        </Show>
      </div>
    )
  }

  const emptySelection = new Set<number>()

  const others = createMemo(() => {
    if (!pins().length) return emptySelection
    const capture = current()
    const tree = watching() ? live.tree() : capture?.shot

    return new Set(tree && !historical() && !view3D() && inspect() ? resolvePins(tree, capture).keys() : [])
  })

  createKeyed(
    () => ({ device: deviceId(), scene: scene(), mode: mode(), watch: watching() }),
    () => setPins([]),
    { equals: (a, b) => a.device === b.device && a.scene === b.scene && a.mode === b.mode && a.watch === b.watch },
  )

  function deselect() {
    setPins([])
    setHover(undefined)

    if (watching()) live.select(undefined)
    else clearSelection()
  }

  function chooseRow(index: number, shift: boolean) {
    if (watching() && live.preview()?.index === index) return cancelPoint()

    const settling = watching() && scrollPending() && !swiping() && !!live.tree()?.cursor

    if (watching() && (live.unavailable() || (!settling && live.checking() && !liveScreen()))) return
    const capture = current()
    const tree = watching() ? live.tree() : capture?.shot

    if (!tree) return
    const next = choose(tree, watching() ? live.selected() : selectedIndex(), index, shift, capture)

    if (next === undefined) return deselect()

    if (settling) {
      // Sidebar rows identify the displayed record without hit testing moving pixels.
      // Keep actions disabled and let the ongoing measurements reconcile the row.
      setUnverified(true)
      live.select(next)

      if (side() === "hierarchy") closeSide()
    } else if (watching()) pickLive(next)
    else pick(next)
  }

  function clearSelection() {
    setPins([])
    closeLiveReview()
    captureSelection = undefined
    resume.selection = undefined
    resume.layerSelection = undefined
    selectNative(undefined)
    select(undefined)
    setHover(undefined)
    setLayout(undefined)
    setAnchor(undefined)
    freeze(undefined)
    setAttached(false)
    draw(false)
  }

  function toggle3D() {
    const displayed = current()
    batch(() => {
      if (!view3D() && displayed?.native) {
        requestApp({ udid: displayed.udid, value: displayed.native.scene.bundleId })
        editApp(undefined)
      }

      if (displayed?.native) clearSelection()
      else closeComment()
      setLayout(undefined)
      draw(false)
      setHover(undefined)
      setView3D(!view3D())
    })
  }

  function toggleLive() {
    if (frozen()) return
    const watch = !liveMode()

    if (watch) liveCamera.saved = undefined
    else captureCamera.saved = undefined
    const tree = live.tree()
    const element = liveElement()
    const displayed = watch ? current() : undefined
    const paired: SceneCapture | undefined = displayed?.native && !view3D() ? sameDevice() : displayed
    const index = paired === displayed ? selection()?.index : undefined
    batch(() => {
      clearSelection()
      setView3D(false)
      setDetail("full")
      // A capture after watching needs a new screenshot and hierarchy from the same observation.
      changeScene((value) => value + 1)
      watchSeed =
        paired && !paired.native ? { capture: paired, index, scene: scene(), sessionID: props.session.id } : undefined

      if (!watch && tree && element && !live.unavailable() && !live.checking())
        captureSelection = { udid: tree.udid, scene: scene(), locator: elementLocator(tree, element) }
      livePreference().set({ enabled: watch })
    })
  }

  function closeSide() {
    setSide(undefined)
    paneTrigger?.focus({ preventScroll: true })
    paneTrigger = undefined
  }

  function toggleSide(value: Side, event: MouseEvent) {
    if (side() === value) return closeSide()

    if (event.currentTarget instanceof HTMLElement) paneTrigger = event.currentTarget
    setSide(value)
    const pane = value === "hierarchy" ? treePane : propertiesPane
    pane?.focus({ preventScroll: true })
  }

  function changeMode(value: Mode) {
    if (value === mode()) return

    if (!livePreference().value?.enabled) {
      if (value === "Inspect") captureCamera.saved = undefined
      else liveCamera.saved = undefined
    }

    const transfer = value === "Inspect" && !packet() && !scrollDrain() ? warm() : undefined
    const ready = transfer?.ready
    const udid = deviceId()
    const sidebarContext = value === "Interact" ? inspectSidebar() : scopedSidebar()
    const shot = !view3D() && current()?.shot

    const pixels =
      shot && shot.image ? { image: shot.image, width: shot.width, height: shot.height } : displayedFrame?.()

    batch(() => {
      clearSelection()

      if (value === "Interact") {
        setView3D(false)
        setDetail("full")
        changeScene((v) => v + 1)
      }

      if (value === "Inspect" && resume.scrolledDevice === deviceId()) changeScene((v) => v + 1)
      setHandoff(udid && pixels ? { udid, api: api(), scene: scene(), revision: revision(), frame: pixels } : undefined)
      retainSidebar(sidebarContext && { ...sidebarContext, scene: scene() })
      const saved = ready && { ...ready, capture: { ...ready.capture, scene: scene() } }
      setPreview(saved)
      requestInspection(
        value === "Inspect" && !packet() && !saved && udid && (resume.scrolledDevice !== udid || !scrollDrain())
          ? {
              ...transfer,
              api: api(),
              udid,
              scene: scene(),
              revision: revision(),
              session: props.session,
              afterScroll: resume.scrolledDevice === udid,
            }
          : undefined,
      )

      if (saved && livePreference().value?.enabled)
        watchSeed = { capture: saved.capture, sessionID: props.session.id, scene: scene() }
      setMode(value)
    })
  }

  function changeDevice(udid: string) {
    if (udid === deviceId()) return
    batch(() => {
      clearSelection()
      retainSidebar(undefined)
      requestApp(undefined)
      editApp(undefined)
      recaptureLayers(0)
      setDetail("full")
      changeScene((v) => v + 1)
      preference().set({ udid })
    })
  }

  function rememberSelection(shot: SceneCapture, index: number) {
    const element = shot.shot.elements[index]
    select(element ? { capture: shot, element, index } : undefined)
    const native = shot.native && selectedLayer(shot, index)
    resume.layerSelection = native ? { udid: shot.udid, scene: shot.scene, target: native } : undefined
    selectNative(resume.layerSelection)
    resume.selection =
      native || !element ? undefined : { udid: shot.udid, scene: shot.scene, ...elementLocator(shot.shot, element) }
  }

  function pick(index: number) {
    const shot = current()
    const element = shot?.shot.elements[index]

    if (!shot || (!element && !shot.native?.layers[index])) return
    retainSidebar(undefined)

    if (selectedIndex() !== index || (selection()?.capture ?? metadataRow()?.capture) !== shot) {
      setAnchor(undefined)
      setAttached(false)
      setLayout(undefined)
      rememberSelection(shot, index)
    }

    if (side() === "hierarchy") closeSide()
  }

  function startComment(index: number, at: CommentAnchor) {
    const capture = current()

    if (capture) choose(capture.shot, selectedIndex(), index, "comment", capture)
    pick(index)
    freeze(current())
    setAnchor(at)
  }

  function closeComment() {
    setAnchor(undefined)
    freeze(undefined)
  }

  function title(row: Selection) {
    if (row.index === undefined)
      return row.element.label + " · " + row.element.width + " × " + row.element.height + " pt"

    return row.element.label || row.element.identifier || row.element.role || ctx.t("element")
  }

  function facts(row: Selection) {
    const {
      element,
      capture: { shot, at, udid },
    } = row

    const path = (value: readonly number[]) => ["root", ...value].join(" / ")

    return [
      [ctx.t("device"), device()?.name],
      ["UDID", udid],
      [ctx.t("runtime"), shot.runtime],
      [ctx.t("captureTime"), at],
      [ctx.t("screen"), shot.width + " × " + shot.height + " pt"],
      [ctx.t("label"), element.label],
      [ctx.t("identifier"), element.identifier],
      [ctx.t("role"), element.role],
      ...(row.capture.native && row.index !== undefined
        ? [
            ["Application", row.capture.native.scene.bundleId],
            ["Build", row.capture.native.scene.buildId],
            ["Runtime session", row.capture.native.scene.runtimeSessionId],
            ["UIView instance", row.capture.native.layers[row.index].instanceId],
          ]
        : []),
      [ctx.t("origin"), "x " + element.x + ", y " + element.y + " pt"],
      [ctx.t("size"), element.width + " × " + element.height + " pt"],
      [ctx.t("path"), element.path && path(element.path)],
      [
        ctx.t("ancestors"),
        element.ancestors
          ?.map((p) => [path(p.path), p.role, p.label, p.identifier].filter(Boolean).join(" · "))
          .join("\n"),
      ],
      ...Object.entries(element.attributes ?? {}),
    ]
      .flatMap(([key, value]) => (value ? [key + ": " + value] : []))
      .join("\n")
  }

  function attach(row: Selection) {
    if (!props.screen.composer.quotable() || attached()) return
    props.screen.composer.attach({
      type: "quote",
      commentID: uuid(),
      source: { label: ctx.t("title"), icon: "monitor", subject: "the iOS simulator" },
      text: facts(row),
    })
    setAttached(true)
    setTools(false)
  }

  // Keep the selected scheme and any in-flight build when the Tools popover closes.
  const [buildRevision, refreshBuildStatus] = createSignal(0)

  const projectTools = (
    <details class="sim-disclosure">
      <summary>{ctx.t("projectBuild")}</summary>
      <Project
        server={props.session.server}
        sessionID={props.session.id}
        onBuild={() => refreshBuildStatus((value) => value + 1)}
        onDevice={(udid) => {
          changeDevice(udid)
          rediscover((v) => v + 1)
        }}
        onRelaunch={async ({ udid, bundleId }) => {
          await ctx.stores.bundles(props.session).update((bundles) => {
            bundles[udid] = bundleId
          })
          batch(() => {
            clearSelection()
            requestApp(undefined)
            editApp(undefined)
            setDetail("full")
            changeScene((v) => v + 1)
            changeDevice(udid)
            rediscover((v) => v + 1)
          })
        }}
      />
    </details>
  )

  const reading = () => list.loading || frame.loading || (view3D() && layers.loading)
  const pending = () => list.error ?? (inspect() && !watching() && !current()?.native ? frame.error : undefined)

  createKeyed(
    () => {
      if (!panel.visible() || !visible()) return
      const cause = pending()

      if (cause) return String(cause)

      if (inspect() && view3D() && layers.error && bundleId())
        return ctx.t("layerFallback") + " " + String(layers.error)

      if (watching() && !returningPair() && live.unavailable() && !live.tree()) return ctx.t("liveTreeUnavailable")
    },
    (title) => {
      const toast = ctx.toast.show({ title, variant: "error" })
      onCleanup(() => toast.dismiss())
    },
  )

  const [screenLoading, setScreenLoading] = createSignal<() => boolean>()
  const displayLoading = () => (deviceId() ? screenLoading()?.() : list.loading)

  createKeyed(
    () =>
      panel.visible() &&
      visible() &&
      !pending() &&
      displayLoading() && { mode: mode(), udid: preference().value?.udid },
    (key) => {
      let toast: ReturnType<typeof ctx.toast.show> | undefined

      const timer = setTimeout(() => {
        toast = ctx.toast.show({
          title: ctx.t("loading"),
          description: key.mode === "Interact" ? ctx.t("waitingForDimensions") : undefined,
          variant: "loading",
          persistent: true,
        })
      }, 300)

      onCleanup(() => {
        clearTimeout(timer)
        toast?.dismiss()
      })
    },
    { equals: (a, b) => a.mode === b.mode && a.udid === b.udid },
  )

  function loadFullHierarchy() {
    if (detail() === "full") refresh((value) => value + 1)
    else setDetail("full")
  }

  function refreshLiveHierarchy() {
    requestInspection(undefined)
    setPreview(undefined)
    resume.live = undefined
    refreshElements((value) => value + 1)
  }

  function refreshPanel() {
    batch(() => {
      if (inspect() && !view3D() && !frozen() && !liveReview() && !draining() && !swiping()) {
        if (watching()) refreshLiveHierarchy()
        else if (packet()) sdkFrames.invalidate()
      }

      rediscover((value) => value + 1)
      refresh((value) => value + 1)
    })
  }

  return (
    <section class="sim-panel sim-field-scope" aria-label={ctx.t("workspace")} data-focus-scope>
      <header class="sim-toolbar">
        <div class="sim-device">
          <ctx.ui.Icon name="monitor" />
          <Select
            aria-label={ctx.t("device")}
            placeholder={ctx.t("device")}
            placement="bottom-start"
            gutter={6}
            options={devices()}
            current={device()}
            value={(item) => item.udid}
            label={(item) =>
              devices().some((d) => d !== item && d.udid !== item.udid && d.name === item.name)
                ? item.name + " · " + item.udid
                : item.name
            }
            onSelect={(item) => {
              if (item) changeDevice(item.udid)
            }}
          />
          <IconButton
            variant="ghost"
            aria-label={ctx.t("refresh")}
            title={ctx.t("refresh")}
            icon={<ctx.ui.Icon name="refresh" />}
            onClick={refreshPanel}
          />
        </div>
        <SegmentedControl
          class="sim-modes"
          aria-label={ctx.t("mode")}
          value={mode()}
          onChange={(value) => {
            if (value === "Inspect" || value === "Interact") changeMode(value)
          }}
        >
          <SegmentedControlItem value="Inspect">{ctx.t("inspect")}</SegmentedControlItem>
          <SegmentedControlItem value="Interact">{ctx.t("interactMode")}</SegmentedControlItem>
        </SegmentedControl>
        <div class="sim-tools max-w-full flex-wrap">
          <Show when={inspect()}>
            <Button
              size="small"
              variant="ghost"
              aria-pressed={liveMode()}
              disabled={!!frozen() || draining()}
              aria-label={ctx.t(liveMode() ? "captureToInspect" : "watchLive")}
              title={ctx.t(liveMode() ? "captureToInspect" : "watchLive")}
              onClick={toggleLive}
            >
              {ctx.t(liveMode() ? "takeCapture" : "liveDisplay")}
            </Button>
            <Show when={refreshLive()}>
              <Button size="small" variant="ghost" disabled={draining() || swiping()} onClick={refreshLiveHierarchy}>
                {ctx.t("refreshElements")}
              </Button>
            </Show>
            <Button
              size="small"
              variant="ghost"
              aria-label={ctx.t("view3D")}
              title={ctx.t("view3D")}
              aria-pressed={view3D()}
              disabled={draining()}
              onClick={toggle3D}
            >
              3D
            </Button>
          </Show>
          <Popover
            open={tools()}
            onOpenChange={setTools}
            placement="bottom-end"
            class="sim-flyout sim-field-scope"
            title={ctx.t("tools")}
            triggerAs={Button}
            triggerProps={{ size: "small", variant: "ghost", "aria-label": ctx.t("tools") }}
            trigger={
              <>
                <ctx.ui.Icon name="sliders" />
                <span>{ctx.t("tools")}</span>
              </>
            }
          >
            <div class="sim-tools-content">
              <Show when={inspect() && !view3D() && !returningPair() && (current() || liveScreen())}>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={scrollPending()}
                  onClick={() => {
                    draw(!drawing())
                    setSide(undefined)
                    setTools(false)
                  }}
                >
                  {ctx.t(drawing() ? "cancelRegion" : "selectRegion")}
                </Button>
              </Show>
              <Show when={selection()}>
                {(row) => (
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={scrollPending() || attached() || !props.screen.composer.quotable()}
                    onClick={() => attach(row())}
                  >
                    {ctx.t(attached() ? "attached" : "attach")}
                  </Button>
                )}
              </Show>
              {projectTools}
              <Show when={device()}>
                {(d) => (
                  <details class="sim-disclosure" onToggle={(event) => setSystem(event.currentTarget.open)}>
                    <summary>{ctx.t("system")}</summary>
                    <Show when={system()}>
                      <System
                        api={api()}
                        udid={d().udid}
                        refresh={() =>
                          batch(() => {
                            clearSelection()
                            setDetail("full")
                            changeScene((v) => v + 1)
                            refresh((v) => v + 1)
                          })
                        }
                      />
                    </Show>
                  </details>
                )}
              </Show>
            </div>
          </Popover>
        </div>
      </header>
      <InspectorStatus
        server={props.session.server}
        sessionID={props.session.id}
        udid={panel.visible() && visible() ? deviceId() : undefined}
        revision={discovery() + buildRevision()}
        receiving={sdkFrames.receiving()}
      />
      <nav class="sim-side-switch" aria-label={ctx.t("inspectorPanes")}>
        <Button
          variant="ghost"
          size="small"
          aria-pressed={side() === "hierarchy"}
          onClick={(event: MouseEvent) => toggleSide("hierarchy", event)}
        >
          <ctx.ui.Icon name="layout-left" />
          {ctx.t("hierarchy")}
        </Button>
        <Button
          variant="ghost"
          size="small"
          aria-pressed={side() === "properties"}
          onClick={(event: MouseEvent) => toggleSide("properties", event)}
        >
          <ctx.ui.Icon name="layout-right" />
          {ctx.t("attributePane")}
        </Button>
      </nav>
      <div
        class="sim-workarea"
        ref={(el) => {
          const observer = new ResizeObserver(() => {
            if (side() && paneTrigger && !paneTrigger.getClientRects().length) {
              setSide(undefined)
              paneTrigger = undefined
            }
          })

          observer.observe(el)
          onCleanup(() => observer.disconnect())
        }}
        style={{
          "--sim-tree-width": treeWidth() === undefined ? undefined : treeWidth() + "px",
          "--sim-properties-width": propertiesWidth() === undefined ? undefined : propertiesWidth() + "px",
        }}
        data-side={side()}
        onKeyDown={(event) => {
          if (event.key === "Escape" && side() && !event.defaultPrevented) {
            event.stopPropagation()
            closeSide()
          }
        }}
      >
        <ResizeHandle
          class="sim-tree-resize"
          direction="horizontal"
          edge="end"
          size={treePane?.offsetWidth ?? 126}
          min={126}
          max={(treePane?.parentElement?.clientWidth ?? 0) * 0.4}
          onResize={(size) =>
            widths.update((draft) => {
              draft.hierarchy = size
            })
          }
        />
        <ResizeHandle
          class="sim-properties-resize"
          direction="horizontal"
          edge="start"
          size={propertiesPane?.offsetWidth ?? 155}
          min={155}
          max={(propertiesPane?.parentElement?.clientWidth ?? 0) * 0.4}
          onResize={(size) =>
            widths.update((draft) => {
              draft.properties = size
            })
          }
        />
        <Show when={side()}>
          <button
            type="button"
            class="sim-backdrop"
            tabindex={-1}
            aria-label={ctx.t("closePane")}
            onClick={closeSide}
          />
        </Show>
        <aside
          ref={treePane}
          tabindex={-1}
          class="sim-side sim-tree-pane"
          role="region"
          aria-label={ctx.t("simTreeTitle")}
        >
          <h2 class="sim-pane-heading">
            {ctx.t("simTreeTitle")}
            <Show when={!inspect() && historical()}> · {ctx.t("lastInspected")}</Show>
          </h2>
          <Show when={!view3D() && (returningPair() ?? current())}>
            {(capture) => (
              <p class="px-3 text-12-regular text-text-weak">
                {ctx.t(capture().native ? "uikitHierarchy" : "axHierarchy")}
              </p>
            )}
          </Show>
          <Show when={current()?.shot.hierarchyKind === "accessibility" && !frame.error}>
            <div class="sim-tree-detail">
              <Button size="small" variant="ghost" disabled={frame.loading} onClick={loadFullHierarchy}>
                {ctx.t(detail() === "full" && frame.loading ? "loadingFullHierarchy" : "loadFullHierarchy")}
              </Button>
            </div>
          </Show>
          <Show when={side() !== "properties" && liveNotice()}>
            {(message) => (
              <p class="sim-empty" role="status">
                {message()}
              </p>
            )}
          </Show>
          <Show
            when={
              historical()?.elements ??
              (watching() ? live.tree()?.elements : (current()?.native?.navigator ?? current()?.shot.elements)) ??
              passiveTree()?.elements
            }
            fallback={
              <Show
                when={inspect() && !pending() && (watching() ? deviceId() && !live.unavailable() : reading())}
                fallback={
                  <Show when={!pending() && !watching()}>
                    <p class="sim-empty">{ctx.t(inspect() ? "noElements" : "inspectHierarchy")}</p>
                  </Show>
                }
              >
                <SimulatorLoading kind="tree" label={ctx.t("readingTree")} />
              </Show>
            }
          >
            {(elements) => (
              <Show keyed when={hierarchyMemory()}>
                {(memory) => (
                  <Hierarchy
                    memory={memory}
                    elements={elements()}
                    live={historical()?.live ?? watching()}
                    native={historical()?.native ?? passiveTree()?.native ?? !!current()?.native}
                    selected={historical()?.index ?? (watching() ? visibleSelection() : selectedIndex())}
                    others={others()}
                    onSelect={(index, shift) => {
                      if (
                        !inspect() ||
                        swiping() ||
                        (scrollPending() && !watching()) ||
                        returningPair() ||
                        passiveTree()
                      )
                        return
                      chooseRow(index, shift)
                    }}
                    onHover={(index) => inspect() && !passiveTree() && setHover(index)}
                    onFocusElement={(index) => inspect() && !passiveTree() && setHover(index)}
                  />
                )}
              </Show>
            )}
          </Show>
        </aside>
        <div
          class="sim-center"
          inert={!!side()}
          ref={keyboardSurface}
          tabindex={-1}
          onKeyDown={(event) => void scrollWithKey(event)}
          onFocusIn={(event) => {
            if (event.target instanceof Element && event.target.matches(":focus-visible")) scrollInput?.warm()
          }}
          onFocusOut={(event) => {
            const target = event.relatedTarget

            if (!(target instanceof Element && keyboardSurface?.contains(target) && target.matches(scrollTargets)))
              scrollInput?.cancel()
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse" && window.matchMedia("(pointer: fine)").matches) scrollInput?.warm()
          }}
          onPointerMove={trackPointer}
          onPointerLeave={() => {
            pointer = undefined
          }}
        >
          <Show when={inspect() && view3D() && deviceId()}>
            <details class="sim-layer-source">
              <summary>
                {current()?.native ? ctx.t("nativeLayers") : ctx.t("axLayers")}
                <Show when={layers.loading}> · {ctx.t("capturingLayers")}</Show>
              </summary>
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  const udid = deviceId()
                  const bundle = (editingApp() ?? bundleId() ?? "").trim()

                  if (!udid || !bundle) return
                  batch(() => {
                    closeComment()

                    if (bundle !== bundleId()) clearSelection()
                    requestApp({ udid, value: bundle })
                    recaptureLayers((n) => n + 1)
                  })
                }}
              >
                <label>
                  {ctx.t("reviewBundle")}
                  <TextInput value={editingApp() ?? bundleId() ?? ""} onInput={(e) => editApp(e.currentTarget.value)} />
                </label>
                <Button type="submit" size="small" disabled={!(editingApp() ?? bundleId())?.trim() || layers.loading}>
                  {ctx.t("captureLayers")}
                </Button>
              </form>
            </details>
            <Show when={current()?.native}>
              {(data) => (
                <Show
                  when={data().scene.truncated || data().scene.nodes.length > (current()?.shot.elements.length ?? 0)}
                >
                  <p class="sim-inline-status" role="status">
                    {ctx.t("capturedLayers", {
                      shown: current()?.shot.elements.length ?? 0,
                      captured: data().scene.nodes.length,
                    })}
                    <Show when={data().scene.truncated}> {ctx.t("partialLayers")}</Show>
                  </p>
                </Show>
              )}
            </Show>
          </Show>
          <Show when={pending() && !list.error && frame.error}>
            <div class="sim-inline-status">
              <div class="flex flex-wrap gap-2">
                <Button size="small" onClick={loadFullHierarchy}>
                  {ctx.t("retryFullHierarchy")}
                </Button>
                <Show when={detail() === "full"}>
                  <Button size="small" variant="ghost" onClick={() => setDetail("quick")}>
                    {ctx.t("useAccessibilitySnapshot")}
                  </Button>
                </Show>
              </div>
            </div>
          </Show>
          <Show
            when={device()?.udid}
            keyed
            fallback={
              <Show when={!list.loading && !list.error}>
                <p role="status" class="sim-empty">
                  {devices().length ? ctx.t("device") : ctx.t("empty")}
                </p>
              </Show>
            }
          >
            {(udid) => (
              <Show
                when={returningPair() ?? current()}
                fallback={
                  <Controls
                    camera={liveCamera}
                    udid={udid}
                    paired={inspect() ? undefined : packet()}
                    api={api()}
                    revision={revision()}
                    interactive={!inspect() || draining()}
                    draining={draining()}
                    handoff={handoffFrame()}
                    onHandoffReady={() => setHandoff(undefined)}
                    onPixels={(read) => setPixels(() => read)}
                    onDisplayed={(read) => setDisplayReader(() => read)}
                    watching={watching()}
                    drawing={drawing()}
                    tools={watching() ? liveTools() : undefined}
                    onScroll={() => {
                      resume.scrolledDevice = udid
                    }}
                    onInputQueue={(drained) => {
                      if (scrollDrain()?.promise === drained) return
                      sdkFrames.invalidate()
                      setScrollDrain({ udid, promise: drained })
                      void drained.then(() => {
                        if (scrollDrain()?.promise === drained) {
                          sdkFrames.invalidate()
                          setScrollDrain(undefined)
                        }
                      })
                    }}
                    onObserved={(read) => setObserved(() => read)}
                    onInspectPoint={inspectPoint}
                    overlay={
                      <>
                        <Show when={previewRect()}>
                          {(rect) => (
                            <span
                              data-inspect-preview=""
                              aria-hidden="true"
                              style={{
                                position: "absolute",
                                "pointer-events": "none",
                                left: (rect().x * 100) / (live.tree()?.width || 1) + "%",
                                top: (rect().y * 100) / (live.tree()?.height || 1) + "%",
                                width: (rect().width * 100) / (live.tree()?.width || 1) + "%",
                                height: (rect().height * 100) / (live.tree()?.height || 1) + "%",
                                border: "2px dashed var(--v2-border-border-focus)",
                              }}
                            />
                          )}
                        </Show>
                        <Show when={!scrollPending() && liveScreen()}>
                          {(screen) => (
                            <Show
                              when={!restricted()}
                              fallback={
                                <div class="absolute inset-0" data-inspect-point="">
                                  <Show when={!live.pendingPoint() && projection()?.rect}>
                                    {(rect) => (
                                      <span
                                        data-sim-tracked=""
                                        aria-hidden="true"
                                        style={{
                                          position: "absolute",
                                          "pointer-events": "none",
                                          left: (rect().x / screen().shot.width) * 100 + "%",
                                          top: (rect().y / screen().shot.height) * 100 + "%",
                                          width: (rect().width / screen().shot.width) * 100 + "%",
                                          height: (rect().height / screen().shot.height) * 100 + "%",
                                          border: "2px dashed var(--v2-border-border-focus)",
                                          "box-sizing": "border-box",
                                        }}
                                      />
                                    )}
                                  </Show>
                                </div>
                              }
                            >
                              <InspectorOverlay
                                capture={screen()}
                                pairedImage={screen() === switchPreview()?.capture ? screen().shot.image : undefined}
                                selected={live.selected()}
                                hover={hover()}
                                drawing={drawing()}
                                onTools={(tools) => setLiveTools(() => tools)}
                                others={others()}
                                onSelect={(index, shift) => {
                                  // A new AX read can replace the clicked button while the user reaches for an arrow.
                                  if (document.activeElement?.matches(".sim-hit:not(:focus-visible)"))
                                    keyboardSurface?.focus({ preventScroll: true })
                                  chooseRow(index, shift)
                                }}
                                onHover={setHover}
                                onComment={(index, point) => {
                                  choose(screen().shot, live.selected(), index, "comment")
                                  pickLive(index)
                                  const element = screen().shot.elements[index]

                                  if (element) void reviewLive(element, point, index)
                                }}
                                pending={pendingNotes()}
                                onMarker={(index, id) => {
                                  pickLive(index)
                                  ctx.links.open({ origin: ctx.id, href: id, session: props.session })
                                }}
                                onRegion={(element, trigger) => {
                                  const box = trigger.getBoundingClientRect()
                                  const { width, height } = screen().shot
                                  draw(false)
                                  void reviewLive(element, {
                                    trigger,
                                    x: box.left + ((element.x + element.width / 2) / width) * box.width,
                                    y: box.top + ((element.y + element.height / 2) / height) * box.height,
                                  })
                                }}
                              />
                            </Show>
                          )}
                        </Show>
                      </>
                    }
                    onLoading={(read) => setScreenLoading(() => read)}
                    still={
                      inspect() &&
                      !watching() &&
                      resume.lastFrame?.still &&
                      resume.lastFrame.udid === udid &&
                      resume.lastFrame.scene === scene() &&
                      resume.lastFrame.revision === revision()
                        ? resume.lastFrame.frame
                        : undefined
                    }
                    fallback={
                      (!inspect() || watching()) &&
                      resume.lastFrame?.udid === udid &&
                      resume.lastFrame.scene === scene() &&
                      resume.lastFrame.revision === revision()
                        ? resume.lastFrame.frame
                        : sameDevice()?.shot
                    }
                    onLastFrame={(id, frame) => {
                      resume.lastFrame = { udid: id, scene: scene(), revision: revision(), frame }
                    }}
                  />
                }
              >
                {(f) => (
                  <Show
                    when={view3D() ? f() : undefined}
                    keyed
                    fallback={
                      <InspectorCanvas
                        camera={captureCamera}
                        capture={f()}
                        scrollPicture={sdkCapture() ? undefined : scrollPicture()}
                        scrollPending={
                          !!returningPair() ||
                          // A settled screenshot can paint before its collection cells are verified.
                          (f().afterScroll &&
                            f() === sameDevice() &&
                            screenLayers.loading &&
                            f().shot.elements.some((row) => row.role.endsWith("Cell"))) ||
                          (scrollPending() && (!sdkCapture() || swiping() || packet() === scrollPacket))
                        }
                        layout={layout()}
                        selected={selection()?.index}
                        hover={hover()}
                        drawing={drawing()}
                        region={selection()?.index === undefined ? selection()?.element : undefined}
                        others={others()}
                        onSelect={chooseRow}
                        onComment={startComment}
                        onHover={setHover}
                        pending={pendingNotes()}
                        onMarker={(index, id) => {
                          pick(index)
                          ctx.links.open({ origin: ctx.id, href: id, session: props.session })
                        }}
                        onRegion={(el, trigger) => {
                          const shot = f()
                          clearSelection()
                          select({ capture: shot, element: el })
                          freeze(shot)
                          const box = trigger.getBoundingClientRect()
                          setAnchor({
                            trigger,
                            x: box.left + ((el.x + el.width / 2) / shot.shot.width) * box.width,
                            y: box.top + ((el.y + el.height / 2) / shot.shot.height) * box.height,
                          })
                        }}
                      />
                    }
                  >
                    {(capture) => (
                      <ViewDebugger
                        rows={rows()}
                        width={capture.shot.width}
                        height={capture.shot.height}
                        reference={capture.native ? undefined : capture.shot.image}
                        selected={selectedIndex()}
                        onSelect={pick}
                        onComment={startComment}
                      />
                    )}
                  </Show>
                )}
              </Show>
            )}
          </Show>
          <Show when={drawing()}>
            <div class="sim-region-tools">
              <span>{ctx.t("regionHelp")}</span>
              <Button size="small" variant="ghost" onClick={() => draw(false)}>
                {ctx.t("cancelRegion")}
              </Button>
            </div>
          </Show>
        </div>
        <aside
          ref={propertiesPane}
          tabindex={-1}
          class="sim-side sim-properties-pane"
          role="region"
          aria-label={ctx.t("attributePane")}
        >
          <h2 class="sim-pane-heading">{ctx.t("attributePane")}</h2>
          <Show when={side() === "properties" && liveNotice()}>
            {(message) => (
              <p class="sim-empty" role="status">
                {message()}
              </p>
            )}
          </Show>
          <Show
            when={historical()}
            fallback={
              <>
                <Show
                  when={watching() && !liveReview()}
                  fallback={
                    <Show
                      keyed
                      when={properties()}
                      fallback={
                        <Show
                          when={inspect() && !watching() && !current() && reading() && !pending()}
                          fallback={<p class="sim-empty">{ctx.t("selectElement")}</p>}
                        >
                          <SimulatorLoading kind="properties" label={ctx.t("readingProperties")} />
                        </Show>
                      }
                    >
                      {(row) => {
                        return (
                          <>
                            <div class="sim-selection">
                              <div>
                                <h3 dir="auto">{row.title}</h3>
                                <Show when={row.identifier && row.identifier !== row.title}>
                                  <code dir="ltr">{row.identifier}</code>
                                </Show>
                              </div>
                              <InspectActions>
                                <IconButton
                                  variant="ghost"
                                  aria-label={ctx.t("commentElement")}
                                  title={ctx.t("commentElement")}
                                  disabled={scrollPending()}
                                  icon={<ctx.ui.Icon name="comment" />}
                                  onClick={(event) => {
                                    const trigger = event.currentTarget
                                    const box = trigger.getBoundingClientRect()

                                    if (watching()) return
                                    freeze(row.capture)
                                    setAnchor({ trigger, x: box.left, y: box.bottom })
                                  }}
                                />
                              </InspectActions>
                            </div>
                            <ReviewTarget
                              {...props}
                              {...row.target}
                              shot={row.capture.shot}
                              udid={row.capture.udid}
                              capturedAt={row.capture.at}
                              identifier={row.identifier}
                              screenCrop={() => commentCrop(row.capture, row.index)}
                              isolatedTexture={(() => {
                                if (!view3D()) return

                                const texture =
                                  row.index === undefined ? undefined : row.capture.native?.layers[row.index]?.texture

                                return texture?.kind === "isolated" ? texture.image : undefined
                              })()}
                              title={row.title}
                              onMeasurements={(read) => {
                                readMeasurements = read
                              }}
                              onLayout={setLayout}
                              pending={pendingNotes()}
                              commentAt={liveReview()?.point ?? anchor()}
                              commentPreview={livePreview()}
                              foregroundBundleId={
                                liveReview() ? measuredForeground(row.capture.shot)?.bundleId : undefined
                              }
                              pinnedOnly={!!liveReview() && !liveEvidence()}
                              commentPending={!!liveReview() && liveReviewLoading()}
                              commentError={liveReviewError()}
                              onCommentClose={() => (watching() ? closeLiveReview() : closeComment())}
                              onCommentOpenChange={(open) => {
                                if (!watching()) freeze(open ? row.capture : undefined)
                              }}
                            />
                          </>
                        )
                      }}
                    </Show>
                  }
                >
                  <Show when={previewElement()} fallback={<p class="sim-empty">{ctx.t("watchProperties")}</p>}>
                    {(element) => (
                      <>
                        <div class="sim-selection">
                          <h3 dir="auto">
                            {element().label || element().identifier || element().role || ctx.t("element")}
                          </h3>
                          <InspectActions>
                            <IconButton
                              variant="ghost"
                              aria-label={ctx.t("commentElement")}
                              title={ctx.t("commentElement")}
                              icon={<ctx.ui.Icon name="comment" />}
                              disabled={restricted() || scrollPending() || !liveScreen() || liveReviewLoading()}
                              onClick={(event) => {
                                const index = live.selected()

                                if (index === undefined) return
                                const trigger = event.currentTarget
                                const box = trigger.getBoundingClientRect()
                                void reviewLive(element(), { trigger, x: box.left, y: box.bottom }, index)
                              }}
                            />
                          </InspectActions>
                        </div>
                        <InspectorDetails
                          element={element()}
                          udid={deviceId()!}
                          capturedAt={live.tree()?.capturedAt}
                          modifiers={[]}
                          constraints={[]}
                          comments={[]}
                        />
                      </>
                    )}
                  </Show>
                </Show>
              </>
            }
          >
            {(saved) => (
              <>
                <small class={returningPair() ? "sr-only" : "sim-empty"}>{ctx.t("lastInspected")}</small>
                <Show when={saved().title} fallback={<p class="sim-empty">{ctx.t("selectElement")}</p>}>
                  <div class="sim-selection">
                    <div>
                      <h3 dir="auto">{saved().title}</h3>
                      <Show when={saved().identifier && saved().identifier !== saved().title}>
                        <code dir="ltr">{saved().identifier}</code>
                      </Show>
                    </div>
                    <Show when={returningPair()}>
                      <InspectActions>
                        <IconButton
                          variant="ghost"
                          aria-label={ctx.t("commentElement")}
                          title={ctx.t("commentElement")}
                          disabled
                          icon={<ctx.ui.Icon name="comment" />}
                        />
                      </InspectActions>
                    </Show>
                  </div>
                  <InspectorDetails
                    element={saved().element}
                    identifier={saved().identifier}
                    viewHierarchy={saved().nativeTarget}
                    capturedAt={saved().capturedAt}
                    udid={saved().udid!}
                    runtime={saved().runtime}
                    mapping={saved().measurements?.mapping}
                    match={saved().measurements?.match}
                    modifiers={saved().measurements?.modifiers ?? []}
                    constraints={saved().measurements?.constraints ?? []}
                    comments={[]}
                  />
                </Show>
              </>
            )}
          </Show>
        </aside>
      </div>
    </section>
  )
}
