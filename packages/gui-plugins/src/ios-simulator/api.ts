import type { ServerRef } from "@opencode/plugin/gui"

type SimulatorApi = ServerRef["client"]["experimental"]["iosSimulator"]

export async function capture(api: SimulatorApi, udid: string, signal: AbortSignal, detail?: "quick" | "full") {
  const shot = await api.snapshot({ udid, detail }, { signal })

  if (!shot.image.startsWith("data:image/png;base64,") || !(shot.width > 0 && shot.height > 0)) {
    throw new Error("Invalid simulator screenshot")
  }

  return shot
}
