import { sourceDigest } from "./contract"
import type { ReviewSource } from "./index"

const outdated = "Source is outdated. Re-inspect the component to locate its declaration."

export async function resolveSourceRange(source: typeof ReviewSource.Type, contents: string) {
  if (!source.sha256 || !source.fingerprint || source.evidenceKind !== "fingerprint")
    throw new Error("Unverified source. Re-inspect the component before jumping to its declaration.")

  const normalized = contents.replaceAll("\r\n", "\n")
  const lines = normalized.split("\n")
  const count = source.endLine - source.startLine + 1

  if (source.startLine < 1 || count < 1) throw new Error(outdated)

  if ((await sourceDigest(contents)) === source.sha256.toLowerCase()) {
    const selected = lines.slice(source.startLine - 1, source.endLine)

    if (selected.length !== count || (await sourceDigest(selected.join("\n"))) !== source.fingerprint.toLowerCase())
      throw new Error(outdated)

    return { start: source.startLine, end: source.endLine }
  }

  const snippet = source.snippet

  if (
    source.snippetTruncated ||
    !snippet?.trim() ||
    snippet.split("\n").length !== count ||
    (await sourceDigest(snippet)) !== source.fingerprint.toLowerCase()
  )
    throw new Error(outdated)

  // Include the line boundaries so a partial line or adjacent duplicate cannot become a candidate.
  const haystack = "\n" + normalized + "\n"
  const needle = "\n" + snippet + "\n"
  const offset = haystack.indexOf(needle)

  if (offset < 0 || haystack.indexOf(needle, offset + 1) >= 0) throw new Error(outdated)
  const start = normalized.slice(0, offset).split("\n").length

  return { start, end: start + count - 1 }
}
