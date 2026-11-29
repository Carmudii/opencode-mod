import { expect, test } from "bun:test"
import { resolveSourceRange } from "./source-navigation"

const contents = "import UIKit\r\nlet save = UIButton()\r\nsave.tag = 1\r\n"

const snippet = "let save = UIButton()\nsave.tag = 1"

const sha256 = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex")

const source = {
  file: "Toolbar.swift",
  startLine: 2,
  endLine: 3,
  confidence: "exact" as const,
  evidenceKind: "fingerprint" as const,
  sha256: sha256(contents),
  fingerprint: sha256(snippet),
}

test("validates an unchanged CRLF file by raw digest and normalized line fingerprint", async () => {
  expect(await resolveSourceRange(source, contents)).toEqual({ start: 2, end: 3 })
})

test("relocates a normalized declaration after CRLF lines are inserted", async () => {
  const moved = "// one\r\n// two\r\n" + contents
  expect(await resolveSourceRange({ ...source, snippet }, moved)).toEqual({ start: 4, end: 5 })
})
