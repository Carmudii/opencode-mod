import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { darwinDeveloperDirs } from "./util/git-executable.js"

/** Select a full Xcode for Simulator tools without changing the machine's xcode-select setting. */
export function simulatorToolEnvironment(): NodeJS.ProcessEnv {
  if (process.platform !== "darwin") return process.env
  const candidates = new Set([...darwinDeveloperDirs(), "/Applications/Xcode.app/Contents/Developer"])
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    const dir = candidate.endsWith(".app") ? join(candidate, "Contents/Developer") : candidate
    if (existsSync(join(dir, "usr/bin/simctl"))) return { ...process.env, DEVELOPER_DIR: dir }
  }
  return process.env
}
