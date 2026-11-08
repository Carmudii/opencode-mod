import type { PersistentPtyInfo } from "@opencode/client/promise"
import type { JSX } from "solid-js"
import { Contract, type ServerRef } from "@opencode/plugin/gui"

export interface PersistentTerminalProps {
  readonly server: ServerRef
  readonly ptyID: string
  readonly visible: boolean
}

/** Existing CLI terminals. Listing and viewing never create terminals; views start as observers. */
export interface PersistentTerminals {
  list(server: ServerRef, sessionID: string): Promise<PersistentPtyInfo[]>
  View(props: PersistentTerminalProps): JSX.Element
}

export const PersistentTerminals = Contract.define<PersistentTerminals, "terminal.persistent">("terminal.persistent")
