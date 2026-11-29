import { execFile } from "node:child_process"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
export async function maestroPath() {
  const local = join(homedir(), ".maestro/bin/maestro")
  return access(local).then(
    () => local,
    () => "maestro",
  )
}

async function flow<T>(
  commands: readonly object[],
  execute: (cli: string, flow: string, directory: string) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), "opencode-maestro-"))
  try {
    const path = join(directory, "action.yaml")
    const steps = commands.map((command) => "- " + JSON.stringify(command))
    await writeFile(path, ["appId: com.apple.springboard", "---", ...steps, ""].join("\n"), { mode: 0o600 })
    return await execute(await maestroPath(), path, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function runMaestroAction(udid: string, command: object, signal?: AbortSignal, inputText?: string) {
  return flow([command], async (cli, path, cwd) => {
    const env = inputText === undefined ? process.env : { ...process.env, MAESTRO_IOS_SIMULATOR_INPUT: inputText }
    await run(cli, ["--device", udid, "test", "--no-ansi", "--test-output-dir", cwd, "--debug-output", cwd, path], {
      cwd,
      env,
      signal,
      timeout: 120000,
    })
  })
}

// The public value describes the app scene. UIKit interface and XCTest device landscape directions are opposite.
export const orientations = {
  portrait: "PORTRAIT",
  landscapeLeft: "LANDSCAPE_RIGHT",
  landscapeRight: "LANDSCAPE_LEFT",
  portraitUpsideDown: "UPSIDE_DOWN",
} as const
let probe: { expires: number; supported: boolean } | undefined
export async function supportsMaestroOrientation(signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (probe && Date.now() < probe.expires) return probe.supported
  let supported = false
  try {
    const commands = Object.values(orientations).map((setOrientation) => ({ setOrientation }))
    supported = await flow(commands, async (cli, path, cwd) => {
      const { stdout } = await run(cli, ["check-syntax", path], { signal, cwd, timeout: 20000 })
      return /^OK$/m.test(stdout.trim())
    })
  } catch {
    signal?.throwIfAborted()
  }
  probe = { supported, expires: Date.now() + (supported ? 300000 : 15000) }
  return supported
}
