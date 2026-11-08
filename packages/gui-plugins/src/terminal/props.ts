import type { ConnectionState } from "./connection-machine"
import type { ServerRef } from "@opencode/plugin/gui"
import type { TerminalModel } from "./model"
import type { TerminalQuoteTarget } from "./quote"

export type TerminalProps = {
  ptyID: string
  server: ServerRef
  ghostty: TerminalModel["ghostty"]
  quote?: TerminalQuoteTarget
  /** Activity observes existing terminals; only its explicit control action may take ownership. */
  manualControl?: boolean
  /** Initial observer attachment. Ordinary terminal tabs keep their native takeover behavior. */
  observer?: boolean
  onConnectionState?: (state: ConnectionState) => void
  onTakeControlReady?: (takeControl: VoidFunction) => void
  onCopyReady?: (copy: () => Promise<void>) => void
  autoFocus?: boolean
  onAutoFocus?: () => void
  onSubmit?: () => void
  /** The connection failed or closed; the pane shows why and stays until it unmounts. */
  onFailure?: () => void
  class?: string
}
