import { createHash } from "node:crypto"
import { Option, Schema } from "effect"

const pageBytes = 2 * 1024 * 1024
export const sceneBytes = 64 * 1024 * 1024
export const sceneNodes = 65_536
const manifest = Schema.Struct({
  nonce: Schema.NonEmptyString,
  truncated: Schema.Literal(false),
  omittedSubtrees: Schema.Literal(0),
  pageCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 })),
  nodeCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: sceneNodes })),
  pageDigests: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))).check(Schema.isMaxLength(1024)),
})

export async function readSceneNodes(
  receipt: Record<string, unknown>,
  readPage: (index: number, maxBytes: number) => Promise<Buffer>,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  if (!("pageCount" in receipt || "pageDigests" in receipt || "nodeCount" in receipt)) return receipt.nodes
  const sealed = Option.getOrUndefined(Schema.decodeUnknownOption(manifest)(receipt))
  if (
    !sealed ||
    "nodes" in receipt ||
    sealed.pageDigests.length !== sealed.pageCount ||
    sealed.nodeCount < sealed.pageCount ||
    sealed.nodeCount > sealed.pageCount * 128
  )
    throw new Error("Invalid or oversized native view scene page manifest")

  const nodes: unknown[] = []
  let remaining = sceneBytes
  for (const [index, digest] of sealed.pageDigests.entries()) {
    signal.throwIfAborted()
    const maxBytes = Math.min(pageBytes, remaining)
    if (maxBytes <= 0) throw new Error("The view hierarchy exceeds its 64 MiB limit")
    const data = await readPage(index, maxBytes)
    signal.throwIfAborted()
    if (data.length > maxBytes) throw new Error("The native view scene exceeds its byte limit")
    remaining -= data.length
    if (createHash("sha256").update(data).digest("hex") !== digest)
      throw new Error("Invalid native view scene page digest")
    const page = JSON.parse(data.toString("utf8"))
    if (page?.index !== index || page.nonce !== sealed.nonce) throw new Error("Invalid native view scene page identity")
    if (
      !Array.isArray(page.nodes) ||
      !page.nodes.length ||
      page.nodes.length > 128 ||
      nodes.length + page.nodes.length > sealed.nodeCount
    )
      throw new Error("Invalid native view scene page size")
    nodes.push(...page.nodes)
  }
  if (nodes.length !== sealed.nodeCount) throw new Error("Incomplete native view scene")
  return nodes
}
