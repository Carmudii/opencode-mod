import type { MountedSession, ServerRef } from "@opencode/plugin/gui"
import type { ElementLocator, Snapshot } from "./review-evidence"
import type { SceneCapture } from "./debugger-scene"
import type { IosReview } from "@opencode/schema/ios-review"

export type Detail = "quick" | "full"

export type Mode = "Inspect" | "Interact"

export type Capture = { udid: string; scene: number; revision: number; detail: Detail; shot: Snapshot; at: string }

type Devices = Awaited<ReturnType<ServerRef["client"]["experimental"]["iosSimulator"]["devices"]>>["devices"]

export type SimulatorResume = {
  mode: Mode
  detail: Detail
  scene: number
  revision: number
  discovery: number
  devices?: { items: Devices; revision: number; received: number }
  capture?: Capture
  screenHierarchy?: { base: Capture; capture?: SceneCapture }
  scrolledDevice?: string
  received?: number
  view3D?: boolean
  layerRevision?: number
  layers?: { capture: SceneCapture; received: number; request: number }
  layerSelection?: { udid: string; scene: number; target: IosReview.ViewHierarchy }
  selection?: { udid: string; scene: number } & ElementLocator
  lastFrame?: { udid: string; frame: { image: string; width: number; height: number } }
}

// Keep only the two most recently visited simulator panels in this window. Images never enter durable storage.
export function simulatorResumes() {
  type Entry = { client: ServerRef["client"]; directory: string; resume: SimulatorResume }

  const sessions = new Map<string, Entry>()

  return (session: MountedSession) => {
    const { key, directory } = session
    const client = session.server.client
    const last = sessions.get(key)

    const entry: Entry =
      last?.client === client && last.directory === directory
        ? last
        : { client, directory, resume: { mode: "Inspect", detail: "full", scene: 0, revision: 0, discovery: 0 } }

    sessions.delete(key)
    sessions.set(key, entry)
    const oldest = sessions.keys().next()

    if (sessions.size > 2 && !oldest.done) sessions.delete(oldest.value)

    return entry.resume
  }
}
