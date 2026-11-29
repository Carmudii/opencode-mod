import { expect, test } from "bun:test"
import { candidateContents, candidatePath } from "./candidate-location"

test("requires the original bytes and the match starting on the selected line", async () => {
  const snippet = '.accessibilityIdentifier(\r\n  "checkout")'
  const text = "// checkout\r\nview" + snippet + "\r\n"
  const bytes = new TextEncoder().encode("\uFEFF" + text)

  const candidate = {
    label: "candidate" as const,
    kind: "accessibility" as const,
    file: "Views/Checkout.swift",
    line: 2,
    snippet,
    fingerprint: new Bun.CryptoHasher("sha256").update(snippet).digest("hex"),
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  }

  expect(await candidateContents(candidate, bytes)).toBe(text)

  for (const line of [0, 1, 3, 9])
    await expect(candidateContents({ ...candidate, line }, bytes)).rejects.toThrow("changed")
  await expect(candidateContents(candidate, bytes.subarray(3))).rejects.toThrow("changed")
  await expect(candidateContents({ ...candidate, fingerprint: candidate.sha256 }, bytes)).rejects.toThrow("changed")
})

test("accepts workspace source paths and rejects absolute paths, traversal and other file types", () => {
  expect(candidatePath("Views/Checkout Screen.storyboard")).toBe(true)

  for (const path of ["/foo.swift", "../foo.swift", "ui/../foo.swift", "C:\\foo.swift", ".git/foo.m", "foo.txt"])
    expect(candidatePath(path)).toBe(false)
})
