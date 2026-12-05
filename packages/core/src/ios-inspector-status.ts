import { execFile } from "node:child_process"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { isFrameDeviceId } from "./ios-simulator-frame.js"
import { installedInspectionBuild } from "./ios-simulator-inspection-frame.js"
import { appContainer, readSceneDiscovery } from "./ios-simulator-source.js"
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"

const exec = promisify(execFile)
type Status = {
  state: "app-missing" | "sdk-missing" | "installed" | "active" | "unknown"
  buildId?: string
  runtimeSessionId?: string
  targetFPS?: 30 | 60
}

// The native SDK holds the mailbox directory open even when no frame has been requested.
// Tie that descriptor and the executable vnode to the same process lifetime.
const watcher = `import ctypes, os, plistlib, subprocess, sys
app, directory, written = sys.argv[1:]
with open(os.path.join(app, "Info.plist"), "rb") as f:
    name = plistlib.load(f)["CFBundleExecutable"]
if not name or os.path.basename(name) != name: raise ValueError("Invalid executable")
exe = os.path.realpath(os.path.join(app, name))
proc = ctypes.CDLL("/usr/lib/libproc.dylib")
def start(pid):
    buf = ctypes.create_string_buffer(136)
    if proc.proc_pidinfo(pid, 3, 0, buf, 136) != 136: return
    if int.from_bytes(buf.raw[12:16], "little") != pid: return
    seconds = int.from_bytes(buf.raw[120:128], "little")
    micros = int.from_bytes(buf.raw[128:136], "little")
    if seconds and micros < 1000000: return (seconds * 1000000 + micros) * 1000
def holders(*args):
    result = subprocess.run(["/usr/sbin/lsof", "-nP", "-t", "-a", *args], capture_output=True, timeout=4)
    if result.returncode not in (0, 1) or (result.returncode and result.stderr):
        raise RuntimeError("Could not read process descriptors")
    return set(int(v) for v in result.stdout.split())
for pid in holders("--", directory):
    born = start(pid)
    path = ctypes.create_string_buffer(4096)
    if not born or born > int(written): continue
    if proc.proc_pidpath(pid, path, len(path)) <= 0 or os.fsdecode(path.value) != exe: continue
    if pid in holders("-p", str(pid), "-d", "txt", "--", exe) and start(pid) == born:
        print("active")
        break`

export async function inspectorRuntimeActive(
  app: string,
  data: string,
  bundle: string,
  build: string,
  signal: AbortSignal,
) {
  const directory = join(data, "Library/Caches/OpenCodeInspector")
  const path = join(directory, "view-scene-info.json")
  const before = await lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
  if (!before?.isFile()) return
  const header = await readSceneDiscovery(data)
  if (
    !header?.refresh?.inspectionFrame ||
    !isFrameDeviceId(header.refresh.sessionId) ||
    header.bundleId !== bundle ||
    header.build?.id !== build
  )
    return
  const { stdout } = await exec(
    "/usr/bin/python3",
    ["-I", "-S", "-c", watcher, app, directory, String(before.mtimeNs)],
    {
      signal,
      timeout: 10000,
      maxBuffer: 4096,
    },
  )
  const after = await lstat(path, { bigint: true })
  if (stdout.trim() !== "active" || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs) return
  const fps = header.refresh.inspectionFrameTargetFPS
  return {
    state: "active",
    buildId: build,
    runtimeSessionId: header.refresh.sessionId,
    ...(fps === 30 || fps === 60 ? { targetFPS: fps } : {}),
  } satisfies Status
}

export async function inspectorStatus(udid: string, bundleId: string, signal: AbortSignal): Promise<Status> {
  signal.throwIfAborted()
  if (!isFrameDeviceId(udid) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundleId)) return { state: "unknown" }
  try {
    let app: string
    try {
      app = await appContainer(udid, bundleId, "app", signal)
    } catch {
      // A failed container lookup can also mean CoreSimulator is unavailable.
      const options = { signal, timeout: 10000, maxBuffer: 16 * 1024 * 1024, env: simulatorToolEnvironment() }
      const list = await exec("/usr/bin/xcrun", ["simctl", "listapps", udid], options)
      const json = exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], options)
      json.child.stdin?.on("error", () => {})
      json.child.stdin?.end(list.stdout)
      const apps = JSON.parse((await json).stdout)
      return {
        state:
          apps && typeof apps === "object" && !Array.isArray(apps) && !Object.hasOwn(apps, bundleId)
            ? "app-missing"
            : "unknown",
      }
    }
    // Only an absent manifest denotes an ordinary app; other verification errors are indeterminate.
    const manifest = await lstat(join(app, "InspectorEvidence.json")).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
    })
    if (!manifest) return { state: "sdk-missing" }
    const build = await installedInspectionBuild(app, signal)
    const data = await appContainer(udid, bundleId, "data", signal)
    return (await inspectorRuntimeActive(app, data, bundleId, build, signal)) ?? { state: "installed", buildId: build }
  } catch {
    signal.throwIfAborted()
    return { state: "unknown" }
  }
}
