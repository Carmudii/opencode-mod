import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { findIosSourceCandidates } from "../src/ios-source-candidates"
import { tmpdir } from "./fixture/tmpdir"

test("reports exact literal bindings with stable provenance, alternatives and one-based lines", async () => {
  await using root = await tmpdir()
  const source = '// header\nText("Buy").accessibilityIdentifier("cart.buy")\n'
  await writeFile(join(root.path, "View.swift"), source)
  const lookup = () => findIosSourceCandidates(root.path, "cart.buy")
  const unique = await lookup()
  expect(unique.status).toBe("unique")
  expect(unique.candidates[0]).toMatchObject({
    file: "View.swift",
    line: 2,
    label: "candidate",
    kind: "accessibility",
    sha256: createHash("sha256").update(source).digest("hex"),
  })
  expect(unique.candidates[0].fingerprint).toBe(createHash("sha256").update(unique.candidates[0].snippet).digest("hex"))
  await writeFile(join(root.path, "A.m"), '[button setAccessibilityIdentifier:@"cart.buy"];')
  await writeFile(
    join(root.path, "B.xib"),
    '<view><accessibility key="accessibilityConfiguration" identifier="cart.buy"/></view>',
  )
  await writeFile(join(root.path, "C.storyboard"), '<view accessibilityIdentifier="cart.buy"/>')
  const alternatives = await lookup()
  expect(alternatives.status).toBe("alternatives")
  expect(alternatives.candidates.map((c) => c.file)).toEqual(["A.m", "B.xib", "C.storyboard", "View.swift"])
  expect(await lookup()).toEqual(alternatives)
})

test("matches UIKit and SnapKit constraint identifiers and excludes unrelated literals", async () => {
  await using root = await tmpdir()
  await writeFile(
    join(root.path, "Layout.swift"),
    [
      'widthConstraint.identifier = "layout.w"',
      'make.width.equalTo(20).labeled("layout.w")',
      'label.text = "layout.w"',
      '// view.accessibilityIdentifier = "layout.w"',
      '/* outer /* nested */ view.accessibilityIdentifier = "layout.w" */',
      'let sample = #"""',
      'view.accessibilityIdentifier = "layout.w"',
      '"""#',
      'view.accessibilityIdentifier = "layout.w" + suffix',
    ].join("\n"),
  )
  await writeFile(
    join(root.path, "Layout.mm"),
    'button.accessibilityIdentifier = @"layout.w";\n[constraint setIdentifier:@"layout.w"];',
  )
  await writeFile(
    join(root.path, "Layout.storyboard"),
    '<!-- <constraint identifier="layout.w"/> -->\n<view id="layout.w"/><constraint\n identifier="layout.w"/>',
  )
  const result = await findIosSourceCandidates(root.path, "layout.w")
  expect(result.candidates.map((c) => [c.file, c.line, c.kind])).toEqual([
    ["Layout.mm", 1, "accessibility"],
    ["Layout.mm", 2, "constraint"],
    ["Layout.storyboard", 3, "constraint"],
    ["Layout.swift", 1, "constraint"],
    ["Layout.swift", 2, "constraint"],
  ])
})

test("skips dependency, test and symlink trees, honors cancellation and marks incomplete scans", async () => {
  await using root = await tmpdir()
  await using outside = await tmpdir()
  const code = 'view.accessibilityIdentifier = "a.b"'
  await writeFile(join(outside.path, "External.swift"), code)
  await symlink(outside.path, join(root.path, "Linked"))
  await symlink(join(outside.path, "External.swift"), join(root.path, "Link.swift"))
  for (const dir of ["Pods", "DerivedData", "FeatureUITests", ".build", "node_modules"]) {
    await mkdir(join(root.path, dir))
    await writeFile(join(root.path, dir, "File.swift"), code)
  }
  await writeFile(join(root.path, "View.swift"), code)
  expect((await findIosSourceCandidates(root.path, "a.b")).candidates.map((c) => c.file)).toEqual(["View.swift"])
  expect((await findIosSourceCandidates(root.path, "a")).status).toBe("none")
  expect((await findIosSourceCandidates(root.path, "a.b", { maxEntries: 1 })).status).toBe("incomplete")
  await expect(findIosSourceCandidates(root.path, "a.b", { signal: AbortSignal.abort() })).rejects.toThrow()
})

test("recognizes typed and inferred constraint variables, SwiftUI and IB runtime configuration", async () => {
  await using project = await tmpdir()
  await writeFile(
    join(project.path, "Layout.swift"),
    [
      "let width = view.widthAnchor.constraint(equalToConstant: 10)",
      'width.identifier = "item"',
      "let height: NSLayoutConstraint = layout()",
      'height.identifier = "item"',
      'Text("Demo").accessibility(identifier: Text("item"))',
      'let accessibilityIdentifier = "item"',
      'ordinary.identifier = "item"',
      'let description = "item"',
    ].join("\n"),
  )
  await writeFile(
    join(project.path, "A.xib"),
    '<userDefinedRuntimeAttribute value="item" type="string" keyPath="accessibilityIdentifier"/>',
  )
  expect((await findIosSourceCandidates(project.path, "item")).candidates.map((c) => [c.file, c.line])).toEqual([
    ["A.xib", 1],
    ["Layout.swift", 2],
    ["Layout.swift", 4],
    ["Layout.swift", 5],
  ])
})

test("an oversized source prevents a false unique claim; an in-flight abort rejects", async () => {
  await using project = await tmpdir()
  await writeFile(join(project.path, "A.swift"), 'button.accessibilityIdentifier = "item"')
  await writeFile(join(project.path, "B.swift"), Buffer.alloc(512 * 1024 + 1))
  const result = await findIosSourceCandidates(project.path, "item")
  expect(result.status).toBe("incomplete")
  expect(result.candidates.map((c) => c.file)).toEqual(["A.swift"])
  const controller = new AbortController()
  const pending = findIosSourceCandidates(project.path, "item", { signal: controller.signal })
  controller.abort(new Error("capture cancelled"))
  await expect(pending).rejects.toThrow("capture cancelled")
})
