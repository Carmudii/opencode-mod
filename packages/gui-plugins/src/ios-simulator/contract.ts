import { Contract, type MountedSession } from "@opencode/plugin/gui"

export const SimulatorSourceSelection = Contract.define<
  {
    title: string
    run(
      session: MountedSession,
      range: { file: string; startLine: number; endLine: number; contents: string },
    ): Promise<void>
  },
  "ios-simulator.source-selection"
>("ios-simulator.source-selection")

export async function sourceDigest(contents: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents))

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}
