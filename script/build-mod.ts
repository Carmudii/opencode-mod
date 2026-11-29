import { $ } from "bun"
import pkg from "../package.json"

await $`${process.execPath} run --cwd packages/cli script/build.ts --single --skip-install ${process.argv.slice(2)}`.env(
  {
    ...process.env,
    OPENCODE_VERSION: pkg.version,
    OPENCODE_CHANNEL: "latest",
  },
)
