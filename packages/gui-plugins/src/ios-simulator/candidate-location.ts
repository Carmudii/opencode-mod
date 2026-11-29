import type { ExperimentalIosSimulatorSourceCandidatesOutput } from "@opencode/client/promise"
import { sourceDigest } from "./contract"

export type Candidate = ExperimentalIosSimulatorSourceCandidatesOutput["candidates"][number]

export function candidatePath(path: string) {
  return (
    /\.(?:swift|mm?|h|xib|storyboard)$/i.test(path) &&
    !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every((part) => part && !part.startsWith("."))
  )
}

export async function candidateContents(candidate: Candidate, bytes: Uint8Array) {
  const outdated = "Source candidate changed. Find source candidates again."

  if (bytes.byteLength > 512 * 1024 || !Number.isSafeInteger(candidate.line) || candidate.line < 1)
    throw new Error(outdated)
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)

  if ((await sourceDigest(raw)) !== candidate.sha256) throw new Error(outdated)
  const text = raw.replace(/^\uFEFF/, "")
  const lines = text.split("\n")
  const snippet = candidate.snippet

  if (!snippet || snippet.length > 1024 || (await sourceDigest(snippet)) !== candidate.fingerprint)
    throw new Error(outdated)
  const section = lines.slice(candidate.line - 1, candidate.line - 1 + snippet.split("\n").length).join("\n")
  const offset = section.indexOf(snippet)

  if (offset < 0 || offset > (lines[candidate.line - 1]?.length ?? -1)) throw new Error(outdated)

  return text
}
