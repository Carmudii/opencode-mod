import type { ServerRef } from "@opencode/plugin/gui"

type SimulatorApi = ServerRef["client"]["experimental"]["iosSimulator"]

export async function capture(api: SimulatorApi, udid: string, signal: AbortSignal, detail?: "quick" | "full") {
  const query = detail === "quick" ? { udid, detail, allowFullFallback: false } : { udid, detail }
  const shot = await api.snapshot(query, { signal })

  if (!shot.image.startsWith("data:image/png;base64,") || !(shot.width > 0 && shot.height > 0)) {
    throw new Error("Invalid simulator screenshot")
  }

  return shot
}
