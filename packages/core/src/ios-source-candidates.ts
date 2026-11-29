import { createHash } from "node:crypto"
import { opendir, realpath, stat } from "node:fs/promises"
import { extname, join, relative } from "node:path"
import { scopedBytes } from "./ios-simulator-source.js"

type Kind = "accessibility" | "constraint"
export type IosSourceCandidate = {
  label: "candidate"
  kind: Kind
  file: string
  line: number
  snippet: string
  fingerprint: string
  sha256: string
}

type Options = { signal?: AbortSignal; maxEntries?: number }
type Match = (kind: Kind, start: number, end: number) => void
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const excluded =
  /^(?:build|dist|out|target|DerivedData|Pods|Carthage|SourcePackages|checkouts|node_modules|vendor|vendors|third[_-]?party|dependencies|coverage|fixtures|examples|samples|docs|fastlane|android|web|__tests__|.*Tests?|.*\.xcassets|.*\.framework|.*\.xcframework|.*\.bundle|.*\.app|.*\.xcodeproj|.*\.xcworkspace)$/i

/** Searches source evidence only. An incomplete scan can never establish uniqueness. */
export async function findIosSourceCandidates(workspace: string, identifier: string, options: Options = {}) {
  if (!identifier.trim() || identifier.length > 256 || /[\x00-\x1f\x7f]/.test(identifier))
    throw new Error("Expected a nonempty identifier of at most 256 characters")
  const maxEntries = options.maxEntries ?? 20_000
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 20_000)
    throw new Error("maxEntries must be between 1 and 20000")
  options.signal?.throwIfAborted()
  const root = await realpath(workspace)
  if (!(await stat(root)).isDirectory()) throw new Error("Expected a workspace directory")
  const candidates: IosSourceCandidate[] = []
  const directories = [root]
  let entries = 0
  let bytesLeft = 32 * 1024 * 1024
  let filesLeft = 2500
  let incomplete = false
  scan: while (directories.length) {
    options.signal?.throwIfAborted()
    const directory = directories.pop()!
    try {
      if ((await realpath(directory)) !== directory) {
        incomplete = true
        continue
      }
      const children = []
      for await (const entry of await opendir(directory)) {
        options.signal?.throwIfAborted()
        if (++entries > maxEntries) {
          incomplete = true
          break scan
        }
        if (!entry.name.startsWith(".") && !entry.isSymbolicLink()) children.push(entry)
      }
      children.sort((a, b) => compare(a.name, b.name))
      const subdirectories = []
      for (const entry of children) {
        options.signal?.throwIfAborted()
        const path = join(directory, entry.name)
        if (entry.isDirectory() && !excluded.test(entry.name)) subdirectories.push(path)
        const ext = extname(entry.name).toLowerCase()
        if (!entry.isFile() || ![".swift", ".m", ".mm", ".h", ".xib", ".storyboard"].includes(ext)) continue
        if (--filesLeft < 0 || bytesLeft <= 0) {
          incomplete = true
          break scan
        }
        try {
          if ((await realpath(path)) !== path) throw new Error("Source path changed")
          const data = await scopedBytes(root, path, Math.min(bytesLeft, 512 * 1024))
          bytesLeft -= data.length
          options.signal?.throwIfAborted()
          const text = new TextDecoder("utf-8", { fatal: true }).decode(data)
          if (!text.includes(identifier) && !text.includes("&")) continue
          const file = relative(root, path)
          let digest: string | undefined
          let line = 1
          let cursor = 0
          const match: Match = (kind, start, end) => {
            if (candidates.length >= 100) {
              incomplete = true
              return
            }
            while (cursor < start) if (text.charCodeAt(cursor++) === 10) line++
            const snippet = text.slice(start, end)
            if (snippet.length > 1024) {
              incomplete = true
              return
            }
            candidates.push({
              label: "candidate",
              kind,
              file,
              line,
              snippet,
              fingerprint: hash(snippet),
              sha256: (digest ??= hash(data)),
            })
          }
          if (ext === ".xib" || ext === ".storyboard") scanXml(text, identifier, match)
          else scanCode(text, identifier, ext === ".swift", match)
        } catch {
          options.signal?.throwIfAborted()
          incomplete = true
        }
      }
      directories.push(...subdirectories.reverse())
    } catch {
      options.signal?.throwIfAborted()
      incomplete = true
    }
  }
  options.signal?.throwIfAborted()
  candidates.sort((a, b) => compare(a.file, b.file) || a.line - b.line)
  const status = incomplete
    ? "incomplete"
    : candidates.length === 0
      ? "none"
      : candidates.length === 1
        ? "unique"
        : "alternatives"
  return { status, candidates } as const
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

type Token = { value: string; start: number; end: number; literal: boolean }

// Consume comments and string bodies as units so examples embedded inside them never become bindings.
function tokens(text: string, swift: boolean) {
  const result: Token[] = []
  const token = /\s+|\/\/[^\n]*|\/\*|#*(?:"""|")|#+|'|[A-Za-z_][A-Za-z0-9_]*|./gy
  let m: RegExpExecArray | null
  while ((m = token.exec(text))) {
    const value = m[0]
    if (/^\s|^\/\//.test(value)) continue
    if (value === "/*") {
      let depth = 1
      let i = token.lastIndex
      while (i < text.length && depth) {
        if (text.startsWith("*/", i)) {
          depth--
          i += 2
        } else if (swift && text.startsWith("/*", i)) {
          depth++
          i += 2
        } else i++
      }
      token.lastIndex = i
      continue
    }
    const literal = value.includes('"') || value === "'"
    if (literal) {
      const hashes = value.match(/^#*/)?.[0] ?? ""
      const close = value.slice(hashes.length) + hashes
      let i = token.lastIndex
      while (i < text.length && !text.startsWith(close, i)) {
        if (text[i] === "\\" && text.startsWith(hashes, i + 1)) i += 2 + hashes.length
        else i++
      }
      if (i >= text.length) break
      token.lastIndex = i + close.length
      result.push({
        value: value === "'" ? "" : text.slice(m.index + value.length, i),
        start: m.index,
        end: token.lastIndex,
        literal: true,
      })
    } else result.push({ value, start: m.index, end: token.lastIndex, literal: false })
  }
  return result
}

function scanCode(text: string, id: string, swift: boolean, match: Match) {
  const t = tokens(text, swift)
  const v = (i: number) => (t[i]?.literal ? undefined : t[i]?.value)
  const constraints = new Set<string>()
  for (let i = 0; i < t.length; i++) {
    // Infer common UIKit anchor declarations such as "let width = view.widthAnchor.constraint(...)".
    if (swift && (v(i) === "let" || v(i) === "var") && v(i + 2) === "=" && v(i + 1)) {
      let end = i + 3
      while (end < i + 35 && (v(end) === "." || /^\w+$/.test(v(end) ?? ""))) {
        if (v(end) === "constraint" && v(end - 1) === "." && v(end + 1) === "(") {
          constraints.add(v(i + 1)!)
          break
        }
        if (v(end + 1) !== "." && v(end) !== ".") break
        end++
      }
    }
    if (v(i) !== "NSLayoutConstraint") continue
    if (v(i - 1) === ":" && v(i - 2)) constraints.add(v(i - 2)!)
    if (v(i + 1) === "*" && v(i + 2)) constraints.add(v(i + 2)!)
  }
  const constraint = (i: number) => /constraint/i.test(v(i) ?? "") || constraints.has(v(i) ?? "")
  for (let i = 0; i < t.length; i++) {
    if (!t[i].literal || t[i].value !== id) continue
    if (!swift && v(i - 1) !== "@") continue
    const prev = i - (swift ? 1 : 2)
    const key = prev - 1
    if (
      v(prev) === "=" &&
      !["+", ".", "?", "[", '"'].includes(v(i + 1) ?? "") &&
      !t[i + 1]?.literal &&
      v(i + 1) !== "@"
    ) {
      if (v(key) === "accessibilityIdentifier" && v(key - 1) === ".") match("accessibility", t[key].start, t[i].end)
      if (v(key) === "identifier" && v(key - 1) === "." && constraint(key - 2))
        match("constraint", t[key - 2].start, t[i].end)
    }
    if (v(prev) === ":" && v(i + 1) === "]") {
      if (v(key) === "setAccessibilityIdentifier") match("accessibility", t[key].start, t[i].end)
      if (v(key) === "setIdentifier" && constraint(key - 1)) match("constraint", t[key - 2].start, t[i].end)
    }
    if (v(prev) !== "(" || v(i + 1) !== ")") continue
    if (v(key - 1) === "." && v(key) === "accessibilityIdentifier") match("accessibility", t[key].start, t[i + 1].end)
    if (
      v(key) === "Text" &&
      v(key - 1) === ":" &&
      v(key - 2) === "identifier" &&
      v(key - 3) === "(" &&
      v(key - 4) === "accessibility" &&
      v(i + 2) === ")"
    )
      match("accessibility", t[key - 4].start, t[i + 2].end)
    if (
      v(key) === "labeled" &&
      v(key - 1) === "." &&
      /(?:\bmake|\bsnp|\$0)\s*\.[\w.()\s,:+-]*$/.test(text.slice(Math.max(0, t[key].start - 256), t[key].start))
    )
      match("constraint", t[key].start, t[i + 1].end)
  }
}

function scanXml(text: string, id: string, match: Match) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<([\w:-]+)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/g
  const attrs = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  for (const tag of text.matchAll(tags)) {
    if (!tag[1]) continue
    const attributes = Array.from(tag[2].matchAll(attrs))
    const runtime =
      tag[1] === "userDefinedRuntimeAttribute" &&
      attributes.some((a) => a[1] === "keyPath" && (a[2] ?? a[3]) === "accessibilityIdentifier")
    for (const a of attributes) {
      const literal = (a[2] ?? a[3]).replace(
        /&(amp|quot|apos|lt|gt);/g,
        (_, key: string) => ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" })[key]!,
      )
      if (literal !== id) continue
      const kind =
        a[1] === "accessibilityIdentifier" ||
        (runtime && a[1] === "value") ||
        (tag[1] === "accessibility" && a[1] === "identifier")
          ? "accessibility"
          : tag[1] === "constraint" && a[1] === "identifier"
            ? "constraint"
            : undefined
      if (!kind) continue
      const start = tag.index + 1 + tag[1].length + a.index
      match(kind, start, start + a[0].length)
    }
  }
}
