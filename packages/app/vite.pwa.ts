import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { VitePWA } from "vite-plugin-pwa"

// The Office previews' engines and fonts (about 52 MB) load only when an Office file opens, so they stay out of the
// precache. The app's own fonts have no hyphenated name, such as `assets/Inter.ttf`.
const officeAsset =
  /(?:^|\/)(?:(?:docx_\w+|ooxml_opc|pptx_wasm|xlsx_wasm)_bg-[\w-]+\.wasm|residentEngineWorker-[\w-]+\.js|(?:Carlito|Caladea|LiberationSans|LiberationSerif|LiberationMono|NotoSansArabic|NotoNaskhArabic|NotoSansHebrew|Gelasio|ComicRelief|Inter|Roboto|SourceSans3|DMSans|DMSerifDisplay|OpenSans|Montserrat|Poppins|Oswald|Heebo)-[\w-]+\.ttf)$/

/** Whether a built file loads on demand instead of being precached. */
export function onDemandAsset(path: string) {
  return officeAsset.test(path)
}

export function serviceWorker() {
  return VitePWA({
    strategies: "generateSW",
    registerType: "prompt",
    injectRegister: false,
    manifest: false,
    integration: {
      // The fallback and denylist follow Vite's resolved `base`, such as `/opencode/` for `vite build --base=/opencode/`.
      configureOptions(config, options) {
        const directory = resolve(config.root, config.build.outDir)
        const prefix = config.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

        options.workbox = {
          ...options.workbox,
          globDirectory: directory,
          manifestTransforms: [
            async (entries) => ({
              manifest: await Promise.all(
                entries
                  .filter((entry) => !onDemandAsset(entry.url))
                  .map(async (entry) => ({
                    ...entry,
                    // Verify the bytes emitted by this build, including when Vite overrides outDir.
                    integrity: `sha256-${createHash("sha256")
                      .update(await readFile(resolve(directory, entry.url)))
                      .digest("base64")}`,
                  })),
              ),
              warnings: [],
            }),
          ],
          navigateFallback: `${config.base}index.html`,
          // Pairing links and browser sign-in must reach the server or its authentication gateway.
          navigateFallbackDenylist: [
            new RegExp(`^${prefix}(?:api|auth)(?:/|$)`),
            new RegExp(`^${prefix}reconnect(?:\\?|$)`),
            /^\/cdn-cgi\/access(?:\/|\?|$)/,
            new RegExp(`^${prefix}(?:_assets|assets)(?:/|$)`),
          ],
        }
      },
    },
    workbox: {
      // Workbox runs after Sentry's upload and cleanup, so do not publish an unuploaded map.
      sourcemap: false,
      clientsClaim: false,
      // Keep each open tab on its complete build until all old clients close.
      skipWaiting: false,
      inlineWorkboxRuntime: true,
      // Include lazy chunks and non-JS dependencies, not just the startup bundle.
      globPatterns: ["**/*"],
      globIgnores: ["**/*.map", "_headers", "_redirects"],
      maximumFileSizeToCacheInBytes: Number.MAX_SAFE_INTEGER,
    },
  })
}
