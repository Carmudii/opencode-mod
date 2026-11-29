import { batch, createMemo, createSignal, onCleanup } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import { elementLocator, matchingElement } from "./review-evidence"
import type { Capture } from "./resume"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]
type Tree = Extract<Awaited<ReturnType<Api["liveHierarchy"]>>, { kind: "hierarchy" }>
type Device = { api: Api; sessionID: string; udid: string; scene: number }
type Observation = Pick<Tree, "udid" | "capturedAt" | "elements" | "width" | "height"> & {
  hierarchyKind: NonNullable<Capture["shot"]["hierarchyKind"]>
  cursor?: string
}

export function liveHierarchy(
  source: () => Device | undefined,
  initial: (key: Device) => { capture: Capture; index?: number } | undefined,
) {
  const device = createMemo(source)
  const [tree, replace] = createSignal<Observation>()
  const [selected, select] = createSignal<number>()
  const [unavailable, setUnavailable] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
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
    previous = key
    setChecking(!!tree())
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    let cursor = tree()?.cursor
    onCleanup(() => {
      controller.abort()
      clearTimeout(timer)
    })

    async function read() {
      const signal = controller.signal
      try {
        const next = await key.api.liveHierarchy({ udid: key.udid, after: cursor }, { signal })
        if (signal.aborted) return
        if (next.udid !== key.udid || !next.cursor) throw new Error("Invalid live hierarchy identity")
        if (next.kind === "idle" && (!tree()?.cursor || cursor !== next.cursor)) {
          cursor = undefined
          setChecking(true)
        } else {
          if (next.kind === "hierarchy" && next.cursor !== tree()?.cursor) {
            const last = tree()
            const index = selected()
            const element = last && index !== undefined ? last.elements[index] : undefined
            const match = last && element ? matchingElement(next, elementLocator(last, element)) : undefined
            batch(() => {
              replace(next)
              select(match)
            })
          }
          cursor = next.cursor
          setChecking(false)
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
    selected,
    select,
    unavailable,
    checking,
  }
}
