import { execFile } from "node:child_process"
import { createHash } from "node:crypto"

type Declaration = { kind: string; name: string; start: number; end: number }
type File = { text: string; hash: string }

const indexes = new Map<string, Declaration[]>()
const fingerprints = new Map<string, string>()
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

function remember<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value!)
  cache.set(key, value)
  return value
}

// The parser receives the bytes already validated by the workspace reader. It never builds the target.
function parse(input: string, signal?: AbortSignal) {
  return new Promise<string | undefined>((resolve) => {
    if (signal?.aborted) return resolve(undefined)
    const compiler = execFile(
      "/usr/bin/xcrun",
      ["swiftc", "-frontend", "-dump-parse", "-"],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", signal },
      (error, stdout) => resolve(error || !stdout.includes('(source_file "<stdin>"') ? undefined : stdout),
    )
    compiler.stdin?.on("error", () => {})
    compiler.stdin?.end(input)
  })
}

function declarations(tree: string) {
  const result: Declaration[] = []
  for (const line of tree.split("\n")) {
    const item = line.match(
      /^\s*\((class|struct|enum|actor|protocol|extension|func|constructor|var)_decl\b.*?\brange=\[<stdin>:(\d+):\d+ - line:(\d+):\d+\] "([^"]+)"/,
    )
    if (item) result.push({ kind: item[1]!, name: item[4]!, start: Number(item[2]), end: Number(item[3]) })
  }
  return result
}

function syntaxFingerprint(tree: string) {
  // Preserve quoted literals. Compiler addresses and source positions vary across runs.
  const volatile =
    /"(?:\\.|[^"\\])*"|\s+(?:decl_context=0x[\da-fA-F]+|range=\[<stdin>:\d+:\d+ - line:\d+:\d+\]|location=<stdin>:\d+:\d+)/g
  return hash(tree.replace(volatile, (value) => (value.startsWith('"') ? value : "")).trim())
}

/** Optional source context, independent of the digest that authenticates a runtime binding. */
export async function swiftDeclaration(file: File, startLine: number, endLine: number, signal?: AbortSignal) {
  if (process.platform !== "darwin" || file.text.length > 256 * 1024 || signal?.aborted) return
  const lines = file.text.split("\n")
  if (startLine < 1 || endLine < startLine || endLine > lines.length) return
  const snippet = lines.slice(startLine - 1, endLine).join("\n")
  if (!snippet.trim() || snippet.length > 12 * 1024) return
  const key = hash(snippet)
  let index = indexes.get(file.hash)
  let fingerprint = fingerprints.get(key)
  const [fileTree, snippetTree] = await Promise.all([
    index ? undefined : parse(file.text, signal),
    fingerprint ? undefined : parse(snippet, signal),
  ])
  if (signal?.aborted) return
  if (fileTree) index = remember(indexes, file.hash, declarations(fileTree), 32)
  if (snippetTree) fingerprint = remember(fingerprints, key, syntaxFingerprint(snippetTree), 256)
  if (!index || !fingerprint) return
  const enclosing = index
    .filter((d) => d.start <= startLine && d.end >= endLine)
    .sort((a, b) => a.end - a.start - (b.end - b.start))
  const type = enclosing.find((d) => !["var", "func", "constructor"].includes(d.kind))
  const method = enclosing.find((d) => d.kind === "func" || d.kind === "constructor")
  const variables = index.filter((d) => d.kind === "var" && d.start === startLine && d.end <= endLine)
  return {
    language: "swift" as const,
    ...(type && { typeName: type.name }),
    ...(method && { functionName: method.name }),
    ...(variables.length === 1 && { symbol: variables[0]!.name }),
    syntaxFingerprint: fingerprint,
  }
}
