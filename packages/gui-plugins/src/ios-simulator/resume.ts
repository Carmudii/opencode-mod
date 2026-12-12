import { createKeyed, type MountedSession, type ServerRef, type ShellTab } from "@opencode/plugin/gui"
import type { VirtualItem } from "@tanstack/solid-virtual"
import type { ElementLocator, Snapshot } from "./review-evidence"
import type { SceneCapture } from "./debugger-scene"
import type { HierarchyElement } from "./hierarchy-model"
import type { InspectionPublication } from "./inspection-frames"
import type { IosReview } from "@opencode/schema/ios-review"

export type Detail = "quick" | "full"

export type Mode = "Inspect" | "Interact"

export type Capture = {
  udid: string
  scene: number
  revision: number
  detail: Detail
  shot: Snapshot
  at: string
  afterScroll?: boolean
}

export type LivePreview = Pick<Capture, "udid" | "at"> & {
  shot: Pick<Snapshot, "elements" | "width" | "height" | "hierarchyKind">
}

export type CameraMemory = {
  saved?: { udid: string; width: number; aspect: number; zoom: number; pan: boolean; left: number; top: number }
}

export type HierarchyMemory = {
  scope: string
  measurements?: VirtualItem[]
  view?: { query: string; branches: Map<string, boolean>; top: number; all?: boolean; selected?: string }
}

type Devices = Awaited<ReturnType<ServerRef["client"]["experimental"]["iosSimulator"]["devices"]>>["devices"]

export type SimulatorResume = {
  hierarchy?: HierarchyMemory
  captureCamera?: CameraMemory
  liveCamera?: CameraMemory
  mode: Mode
  detail: Detail
  scene: number
  revision: number
  discovery: number
  devices?: { items: Devices; revision: number; received: number }
  capture?: Capture
  previous?: { udid: string; scene: number; revision: number; bundleId: string; publication: InspectionPublication }
  paired?: SceneCapture & { publication: InspectionPublication }
  screenHierarchy?: { base: Capture; capture?: SceneCapture }
  scrolledDevice?: string
  received?: number
  view3D?: boolean
  layerRevision?: number
  layers?: { capture: SceneCapture; received: number; request: number }
  layerSelection?: { udid: string; scene: number; target: IosReview.ViewHierarchy }
  selection?: { udid: string; scene: number } & ElementLocator
  live?: { scene: number; capture: LivePreview; index?: number }
  lastFrame?: {
    udid: string
    scene: number
    revision: number
    still?: true
    tree?: { native: boolean; elements: HierarchyElement[] }
    frame: { image: string; width: number; height: number }
  }
}

// Session controls follow their open shell tab. Only recent panels retain the large pixel/scene payloads.
export function simulatorResumes(tabs: () => readonly ShellTab[]) {
  type Entry = { tab: string; client: ServerRef["client"]; directory: string; resume: SimulatorResume }

  const sessions = new Map<string, Entry>()
  const recent = new Set<SimulatorResume>()
  let previous = new Set<string>()

  createKeyed(
    () => new Set(tabs().map((tab) => tab.key)),
    (open) => {
      for (const [key, entry] of sessions) {
        if (!previous.has(entry.tab) || open.has(entry.tab)) continue
        recent.delete(entry.resume)
        sessions.delete(key)
      }

      previous = open
    },
  )

  return (session: MountedSession) => {
    const { key, directory, tab } = session
    const client = session.server.client
    const last = sessions.get(key)

    const entry: Entry =
      last?.client === client && last.directory === directory
        ? last
        : { tab, client, directory, resume: { mode: "Inspect", detail: "full", scene: 0, revision: 0, discovery: 0 } }

    if (last) recent.delete(last.resume)
    entry.tab = tab
    sessions.delete(key)
    sessions.set(key, entry)
    recent.add(entry.resume)
    const oldest = recent.values().next()

    if (recent.size > 8 && !oldest.done) {
      const state = oldest.value
      const capture = state.paired ?? state.capture

      if (state.mode === "Inspect" && capture?.scene === state.scene && capture.revision === state.revision) {
        const { image, width, height } = capture.shot
        const screen = state.screenHierarchy

        const native =
          state.paired?.native ??
          (screen?.base === capture && state.detail === "full" ? screen.capture?.native : undefined)

        if (state.paired && native) {
          const { udid, scene, revision, publication } = state.paired
          state.previous = { udid, scene, revision, publication, bundleId: native.scene.bundleId }
        }

        const elements = (native?.navigator ?? capture.shot.elements).map(
          ({ identifier, label, role, path, ancestors, width, height }) => ({
            identifier,
            label,
            role,
            path,
            ancestors,
            width,
            height,
          }),
        )

        state.lastFrame = {
          udid: capture.udid,
          scene: capture.scene,
          revision: capture.revision,
          still: true,
          tree: { native: !!native, elements },
          frame: { image, width, height },
        }
      }

      state.capture = undefined
      state.paired = undefined
      state.layers = undefined
      state.screenHierarchy = undefined
      recent.delete(state)

      // Keep one display-only image for older open tabs, newest first. Charge two bytes per data URL character.
      let remaining = 16 * 1024 * 1024

      for (const { resume } of Array.from(sessions.values()).reverse()) {
        if (!resume.lastFrame || recent.has(resume)) continue
        const bytes = (resume.lastFrame.frame.image.length + JSON.stringify(resume.lastFrame.tree ?? []).length) * 2

        if (bytes <= remaining) remaining -= bytes
        else resume.lastFrame = undefined
      }
    }

    return entry.resume
  }
}
