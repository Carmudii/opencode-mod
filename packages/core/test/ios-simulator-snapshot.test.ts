import { expect, test } from "bun:test"
import { readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { captureFullSnapshot, readSnapshot, snapshotElements, snapshotScreen } from "../src/ios-simulator"

test("pairs AX screen points with a screenshot in the same orientation", () => {
  const root = { attributes: { bounds: "[0,0][393,852]" } }
  expect(snapshotScreen(root, 1179, 2556)).toEqual({ x: 0, y: 0, width: 393, height: 852 })
  expect(() => snapshotScreen(root, 2556, 1179)).toThrow("Screenshot dimensions changed")
})

test("full hierarchy exposes measured anonymous ancestors by native path", () => {
  const root: Parameters<typeof snapshotElements>[0] = {
    attributes: { bounds: "[0,0][40,40]" },
    children: [{ attributes: { bounds: "[1,2][5,6]", role: "AXButton" } }, { attributes: { bounds: "[2,3][6,7]" } }],
  }
  const full = Array.from(snapshotElements(root, "full"))
  expect(full.map((node) => node.path)).toEqual([[], [0]])
  expect(full[0]).toMatchObject({ width: 40, height: 40, label: "", role: "", identifier: "" })
  expect(full[1].role).toBe("AXButton")
  expect(Array.from(snapshotElements(root, "quick")).map((node) => node.path)).toEqual([[0]])
})

// The simulator provider is macOS-only; this fixture uses a POSIX executable.
test.skipIf(process.platform === "win32")(
  "captures at the root boundary and awaits successful provider cleanup",
  async () => {
    await using directory = await tmpdir()
    const cli = join(directory.path, "maestro")
    await writeFile(
      cli,
      `#!/bin/sh
cd "$(dirname "$0")" || exit 2
printf 'notice\\n{\\n  "attributes": {},\\n  "children": [\\n  ]'
test ! -e captured || exit 3
printf '\\n}'
i=0
while [ ! -f captured ] && [ "$i" -lt 100 ]; do sleep 0.01; i=$((i+1)); done
test -f captured || exit 4
echo "$2" > finished
test "$2" != fail
`,
      { mode: 0o700 },
    )
    const shot = async () => {
      await writeFile(join(directory.path, "captured"), "")
      return Buffer.from("png")
    }
    expect(await captureFullSnapshot(cli, "fixture", new AbortController().signal, shot)).toEqual({
      root: { attributes: {}, children: [] },
      png: Buffer.from("png"),
    })
    expect((await readFile(join(directory.path, "finished"), "utf8")).trim()).toBe("fixture")
    await unlink(join(directory.path, "captured"))
    await expect(captureFullSnapshot(cli, "fail", new AbortController().signal, shot)).rejects.toThrow()
    expect((await readFile(join(directory.path, "finished"), "utf8")).trim()).toBe("fail")
  },
)

test.skipIf(process.platform === "win32")(
  "cancels both pending screenshot and Maestro after the hierarchy prints",
  async () => {
    await using directory = await tmpdir()
    const cli = join(directory.path, "maestro")
    await writeFile(cli, "#!/bin/sh\nprintf '{\\n}'\nexec sleep 10\n", { mode: 0o700 })
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    const capture = captureFullSnapshot(
      cli,
      "fixture",
      controller.signal,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          started.resolve()
        }),
    )
    await started.promise
    controller.abort()
    await expect(capture).rejects.toHaveProperty("name", "AbortError")
  },
)

test.skipIf(process.platform === "win32")(
  "an aborted capture settles only after a TERM-resistant provider exits",
  async () => {
    await using directory = await tmpdir()
    const cli = join(directory.path, "maestro")
    const pidFile = join(directory.path, "pid")
    await writeFile(cli, '#!/bin/sh\ntrap "" TERM\necho $$ > "$(dirname "$0")/pid"\nprintf "{\\n}"\nexec sleep 15\n', {
      mode: 0o700,
    })
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    const capture = captureFullSnapshot(cli, "fixture", controller.signal, async () => {
      started.resolve()
      return Buffer.alloc(0)
    })
    await started.promise
    const pid = Number(await readFile(pidFile, "utf8"))
    const nextCli = join(directory.path, "retry")
    await writeFile(nextCli, `#!/bin/sh
if kill -0 ${pid} 2>/dev/null; then exit 9; fi
printf '{"attributes":{}\\n}'
`, { mode: 0o700 })
    controller.abort()
    const retry = captureFullSnapshot(nextCli, "fixture", new AbortController().signal, async () => Buffer.alloc(0))
    try {
      await expect(capture).rejects.toHaveProperty("name", "AbortError")
      expect(() => process.kill(pid, 0)).toThrow()
      expect((await retry).root).toEqual({ attributes: {} })
    } finally {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  },
)

test("explicit quick failure skips Maestro and legacy quick retains full fallback", async () => {
  let runs = 0
  const quick = async () => undefined
  const full = async () => {
    runs++
    return { root: { attributes: {} }, png: Buffer.alloc(0) }
  }
  const signal = new AbortController().signal
  await expect(readSnapshot("device", "quick", false, signal, quick, full)).rejects.toThrow(
    "Accessibility snapshot unavailable",
  )
  expect(runs).toBe(0)
  expect((await readSnapshot("device", "quick", true, signal, quick, full)).hierarchyKind).toBe("full")
  expect((await readSnapshot("device", "full", false, signal, quick, full)).hierarchyKind).toBe("full")
  expect(runs).toBe(2)
})
