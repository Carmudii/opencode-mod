import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import { sameTargetGeometry } from "./api"
import { conflictingApplications, elementLocator, matchingElement } from "./review-evidence"
import { accessibilityTargets, accessibilityVisibleRects } from "./ax-screen-targets"
import type { Picture } from "./live-frame"
import type { Capture, LivePreview } from "./resume"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type Tree = Extract<Awaited<ReturnType<Api["liveHierarchy"]>>, { kind: "hierarchy" }>

type Device = {
  api: Api
  sessionID: string
  udid: string
  scene: number
  afterScroll: boolean
  refresh: number
  scrollUpdate?: number
  paused?: boolean
}

type Observation = Pick<Tree, "udid" | "capturedAt" | "elements" | "width" | "height"> & {
  hierarchyKind: NonNullable<Capture["shot"]["hierarchyKind"]>
  cursor?: string
}

function pointTarget(tree: Observation, point: { x: number; y: number }) {
  const rects = accessibilityVisibleRects(tree)

  const hit = accessibilityTargets(tree, rects).findLast(({ index }) => {
    const rect = rects.get(index)

    return (
      rect && point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height
    )
  })

  if (hit) return { index: hit.index, rect: rects.get(hit.index)! }
}

// A neighboring cell may occupy the original tap by the time AX returns.
// Only follow a displacement when the fresh hit still identifies the clicked record.
function confirmedTarget(
  last: Observation,
  next: Tree,
  point: { x: number; y: number },
  preview?: { x: number; y: number },
) {
  const origin = preview && pointTarget(last, point)

  if (!preview || !origin || (preview.x === origin.rect.x && preview.y === origin.rect.y))
    return pointTarget(next, point)

  const hit = pointTarget(next, {
    x: point.x + preview.x - origin.rect.x,
    y: point.y + preview.y - origin.rect.y,
  })

  if (!hit) return
  const before = last.elements[origin.index]
  const after = next.elements[hit.index]

  if (before.label !== after.label || before.role !== after.role) return

  if (matchingElement(next, elementLocator(last, before)) === hit.index) return hit
}

export function liveHierarchy(
  source: () => Device | undefined,
  initial: (key: Device) => { capture: LivePreview; index?: number } | undefined,
  displayed: () => Picture | undefined,
  scrollLane?: () => (() => object | undefined) | undefined,
  onHierarchy?: (tree: Tree) => void,
  onPoint?: (tree: Tree, current: number | undefined, hit: number, shift: boolean) => number | undefined,
  previewRect?: () => { x: number; y: number } | undefined,
) {
  const device = createMemo(source)
  const [confirmation, confirm] = createSignal<{ cursor: string; picture: Picture }>()
  const [tree, replace] = createSignal<Observation>()
  const [selected, select] = createSignal<number>()
  const [unavailable, setUnavailable] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [settledLane, setSettledLane] = createSignal<object>()
  const [settledUpdate, setSettledUpdate] = createSignal<number>()

  const [probe, setProbe] = createSignal<{
    device: Device
    index?: number
    point?: { x: number; y: number; shift: boolean }
  }>()

  const observation = createMemo(() => {
    const key = device()
    const request = probe()

    return key && { ...key, probe: request?.device === key ? request : undefined }
  })

  const [pendingProbe, setPendingProbe] = createSignal<ReturnType<typeof probe>>()
  let previous: ReturnType<typeof observation>

  createKeyed(observation, (key) => {
    if (
      previous?.api !== key.api ||
      previous.sessionID !== key.sessionID ||
      previous.udid !== key.udid ||
      previous.scene !== key.scene
    ) {
      const seed = initial(key)
      const capture = seed?.capture
      batch(() => {
        replace(
          capture && {
            udid: capture.udid,
            capturedAt: capture.at,
            elements: capture.shot.elements,
            width: capture.shot.width,
            height: capture.shot.height,
            hierarchyKind: capture.shot.hierarchyKind ?? "full",
          },
        )
        select(seed?.index)
        setUnavailable(false)
      })
    }

    const manual = previous !== undefined && key.refresh !== previous.refresh
    const confirming = key.probe !== undefined && key.probe !== previous?.probe
    const refreshed = key.scrollUpdate !== previous?.scrollUpdate && key.afterScroll
    previous = key

    if (manual) {
      setUnavailable(false)

      // A transition preview has no verified cursor. Retire its hit targets for this explicit read.
      if (!tree()?.cursor) {
        replace(undefined)
        select(undefined)
      }
    }

    // The selected row remains available to the visual tracker during its one-shot
    // confirmation. The panel has already fenced off the unverified hit map.
    setChecking((previous) => manual || (!!tree() && (!confirming || previous)))

    if (key.paused) return
    const controller = new AbortController()

    if (confirming) setPendingProbe(key.probe)
    onCleanup(() => {
      if (pendingProbe() === key.probe) setPendingProbe(undefined)
      confirm(undefined)
    })
    let timer: ReturnType<typeof setTimeout>
    let settling = key.afterScroll && (manual || refreshed || !tree()?.cursor)
    const lane = key.afterScroll && scrollLane?.()
    let quiet: { stamp: object; since: number; tree: Tree } | undefined
    let observed: Tree | undefined
    let empty: Tree | undefined
    let settlingReads = 0
    let failures = 0
    let fresh = manual || confirming
    let cursor = manual || refreshed || confirming ? undefined : tree()?.cursor
    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })

    async function read() {
      const signal = controller.signal

      try {
        const laneActive = lane && scrollLane?.() === lane
        const beforeLane = laneActive ? lane() : undefined
        const started = performance.now()

        if (laneActive && (!settledLane() || beforeLane !== settledLane())) {
          settling = true
          cursor = undefined
        }

        const point = fresh && confirming ? key.probe?.point : undefined
        const query = fresh ? { udid: key.udid, fresh: true } : { udid: key.udid, after: cursor }
        fresh = false
        const before = displayed()
        let next = await key.api.liveHierarchy(query, { signal })

        if (signal.aborted) return

        if (next.udid !== key.udid || !next.cursor) throw new Error("Invalid live hierarchy identity")

        // Quick AX can briefly contain only the app during a transition.
        // Keep the previous tree passive for one cursor read. An idle reply
        // confirms the empty screen, so commit it instead of keeping stale rows.
        const lastTree = tree()

        if (empty && next.kind === "idle" && next.cursor === empty.cursor) next = empty
        else if (
          !empty &&
          !settling &&
          !point &&
          cursor &&
          lastTree?.cursor === cursor &&
          next.kind === "hierarchy" &&
          next.elements.length <= 1 &&
          (!next.elements.length ||
            (next.elements[0].path?.length === 0 && next.elements[0].role.endsWith("Application"))) &&
          lastTree.elements.length > next.elements.length &&
          lastTree.width === next.width &&
          lastTree.height === next.height &&
          !conflictingApplications(lastTree, next)
        ) {
          empty = next
          cursor = next.cursor
          setChecking(true)
          timer = setTimeout(() => void read(), 16)

          return
        }

        empty = undefined

        let acceptedLane: object | undefined

        // A requested point can be inspected from one fresh measurement while
        // motion continues. It cannot certify that the scroll lane has settled.
        if (!point && laneActive && settling) {
          const stamp = lane()

          if (!stamp || beforeLane !== stamp || next.kind !== "hierarchy") quiet = undefined
          else if (!quiet || quiet.stamp !== stamp || !sameTargetGeometry(quiet.tree, next))
            quiet = { stamp, since: started, tree: next }
          else if (performance.now() - quiet.since >= 100) {
            acceptedLane = stamp
            settling = false
          }

          if (settling) {
            setChecking(true)
            timer = setTimeout(() => void read(), 65)

            return
          }
        }

        if (!point && settling && next.kind === "hierarchy") {
          const stable = observed && (observed.cursor === next.cursor || sameTargetGeometry(observed, next))
          observed = next

          if (!stable && ++settlingReads < 3) {
            setChecking(true)
            timer = setTimeout(() => void read(), 16)

            return
          }

          // A manual refresh that never settled cannot verify which record occupies a moving, reused slot.
          if (manual && !stable) select(undefined)
          settling = false
        }

        if (next.kind === "idle" && (!tree()?.cursor || cursor !== next.cursor)) {
          cursor = undefined
          setChecking(true)
        } else {
          if (next.kind === "hierarchy" && (!cursor || next.cursor !== tree()?.cursor)) {
            const last = tree()
            const index = selected()
            const element = last && index !== undefined ? last.elements[index] : undefined
            const match = last && element ? matchingElement(next, elementLocator(last, element)) : undefined
            const candidate = match === undefined ? undefined : next.elements[match]

            // Reusable cells can retain both their AX identifier and path after changing records.
            const sameRecord =
              candidate && element && candidate.label === element.label && candidate.role === element.role

            let selection = sameRecord ? match : undefined

            if (
              point &&
              last &&
              last.width === next.width &&
              last.height === next.height &&
              !conflictingApplications(last, next)
            ) {
              const hit = confirmedTarget(last, next, point, previewRect?.())

              if (hit) selection = onPoint ? onPoint(next, selection, hit.index, point.shift) : hit.index
            }

            batch(() => {
              if (point && pendingProbe() === key.probe) setPendingProbe(undefined)
              replace(next)
              select(selection)
              onHierarchy?.(next)
            })
          }

          // The digest and native JPEG carry their last change timestamps. A newly
          // completed read can also confirm geometry while the same pixels stay decoded.
          if (before && displayed() === before) confirm({ cursor: next.cursor, picture: before })
          cursor = next.cursor
          setChecking(false)

          if (next.kind === "hierarchy" && !(point && laneActive)) {
            batch(() => {
              setSettledUpdate(key.scrollUpdate)

              if (acceptedLane) setSettledLane(acceptedLane)
            })
          }
        }

        setUnavailable(false)
        failures = 0
      } catch {
        if (signal.aborted) return
        setUnavailable(true)
        setChecking(false)
        failures = Math.min(5, failures + 1)
      } finally {
        if (pendingProbe() === key.probe) setPendingProbe(undefined)
      }

      if (!signal.aborted) timer = setTimeout(() => void read(), failures ? 500 * 2 ** failures : 16)
    }

    void read()
  })

  return {
    confirmation,
    tree: () => {
      const key = device()
      const snapshot = tree()

      return key &&
        key.api === previous?.api &&
        key.sessionID === previous.sessionID &&
        key.udid === previous.udid &&
        key.scene === previous.scene
        ? snapshot
        : undefined
    },
    offer(capture: Capture) {
      const key = device()

      if (!key || key.udid !== capture.udid || key.scene !== capture.scene || tree()?.cursor) return
      replace({
        udid: capture.udid,
        capturedAt: capture.at,
        width: capture.shot.width,
        height: capture.shot.height,
        elements: capture.shot.elements,
        hierarchyKind: capture.shot.hierarchyKind ?? "accessibility",
      })
    },
    selected,
    pendingPoint: () => pendingProbe()?.point,
    // Feedback only. Actions, persistence and identity matching use selected() after the fresh read.
    preview: createMemo(() => {
      const point = pendingProbe()?.point
      const last = tree()

      if (point && last?.cursor && !unavailable()) return pointTarget(last, point)
    }),
    selectAt(x: number, y: number, shift = false) {
      const key = device()

      if (!key || key.paused) return
      setProbe({ device: key, point: { x, y, shift } })
    },
    select(index: number | undefined, verify = false) {
      batch(() => {
        const key = device()
        const request = probe()

        if (verify && index !== undefined && key) {
          if (selected() !== index || request?.index !== index || request.device !== key)
            setProbe({ device: key, index })
        } else if (request && request === pendingProbe() && (request.point || request.index !== index))
          setProbe(undefined)
        select(index)
      })
    },
    unavailable,
    checking,
    settledUpdate,
    settledLane,
  }
}
