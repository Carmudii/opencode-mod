import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import { sameTargetGeometry } from "./api"
import { elementLocator, matchingElement } from "./review-evidence"
import type { Picture } from "./live-frame"
import type { Capture } from "./resume"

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

export function liveHierarchy(
  source: () => Device | undefined,
  initial: (key: Device) => { capture: Capture; index?: number } | undefined,
  displayed: () => Picture | undefined,
) {
  const device = createMemo(source)
  const [confirmation, confirm] = createSignal<{ cursor: string; picture: Picture }>()
  const [tree, replace] = createSignal<Observation>()
  const [selected, select] = createSignal<number>()
  const [unavailable, setUnavailable] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [settledUpdate, setSettledUpdate] = createSignal<number>()
  let previous: Device | undefined

  createKeyed(device, (key) => {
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

    setChecking(manual || !!tree())

    if (key.paused) return
    const controller = new AbortController()
    onCleanup(() => confirm(undefined))
    let timer: ReturnType<typeof setTimeout>
    let settling = key.afterScroll && (manual || refreshed || !tree()?.cursor)
    let observed: Tree | undefined
    let settlingReads = 0
    let failures = 0
    let fresh = manual
    let cursor = manual || refreshed ? undefined : tree()?.cursor
    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })

    async function read() {
      const signal = controller.signal

      try {
        const query = fresh ? { udid: key.udid, fresh: true } : { udid: key.udid, after: cursor }
        fresh = false
        const before = displayed()
        const next = await key.api.liveHierarchy(query, { signal })

        if (signal.aborted) return

        if (next.udid !== key.udid || !next.cursor) throw new Error("Invalid live hierarchy identity")

        if (settling && next.kind === "hierarchy") {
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

            batch(() => {
              replace(next)
              select(sameRecord ? match : undefined)
            })
          }

          // The digest and native JPEG carry their last change timestamps. A newly
          // completed read can also confirm geometry while the same pixels stay decoded.
          if (before && displayed() === before) confirm({ cursor: next.cursor, picture: before })
          cursor = next.cursor
          setChecking(false)

          if (next.kind === "hierarchy") setSettledUpdate(key.scrollUpdate)
        }

        setUnavailable(false)
        failures = 0
      } catch {
        if (signal.aborted) return
        setUnavailable(true)
        setChecking(false)
        failures = Math.min(5, failures + 1)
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
    select,
    unavailable,
    checking,
    settledUpdate,
  }
}
