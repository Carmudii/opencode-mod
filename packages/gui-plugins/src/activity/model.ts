import type { PersistentPtyInfo, SessionInfo, SessionMessageInfo, ShellInfo } from "@opencode/client/promise"
import type { ServerRef } from "@opencode/plugin/gui"
import { Predicate } from "effect"

export type AgentRow = {
  kind: "agent"
  key: string
  id: string
  parent?: string
  depth: number
  title: string
  info: SessionInfo
}

export type ShellRow = {
  kind: "shell"
  key: string
  id?: string
  parent: string
  depth: number
  title: string
  directory: string
  mode: "foreground" | "background"
  status: string
  started: number
  finished?: number
  output: string
  info?: ShellInfo
}

export type TerminalRow = {
  kind: "terminal"
  key: string
  id: string
  parent: string
  depth: number
  title: string
  info: PersistentPtyInfo
}

export type ActivityRow = AgentRow | ShellRow | TerminalRow

/** Keeps process identities independent of row order and preserves a tool's key while its shell registers. */
export function activityRows(input: {
  root: string
  sessions: readonly SessionInfo[]
  messages: (id: string) => readonly SessionMessageInfo[]
  shells: (id: string) => readonly ShellInfo[]
  terminals: readonly PersistentPtyInfo[]
}) {
  const rows: ActivityRow[] = []
  const visited = new Set<string>()

  const visit = (id: string, depth: number) => {
    if (visited.has(id)) return

    visited.add(id)
    const info = input.sessions.find((session) => session.id === id)

    if (!info) return

    rows.push({ kind: "agent", key: `agent:${id}`, id, parent: info.parentID, depth, title: info.title ?? id, info })
    const listed = input.shells(id)
    const linked = new Set<string>()

    const completed = new Map(
      input.messages(id).flatMap((message) => {
        if (message.type !== "synthetic" || message.metadata?.source !== "shell") return []

        const metadata = message.metadata

        const status =
          metadata.timeout === true
            ? "timeout"
            : metadata.state === "cancelled" || Predicate.isString(metadata.signal)
              ? "killed"
              : metadata.state === "error" || (Predicate.isNumber(metadata.exit) && metadata.exit !== 0)
                ? "error"
                : "completed"

        return [metadata.shellID, metadata.jobID].flatMap((id) =>
          Predicate.isString(id) ? [[id, status] as const] : [],
        )
      }),
    )

    input.messages(id).forEach((message) => {
      if (message.type !== "assistant") return

      message.content.forEach((part) => {
        if (
          part.type !== "tool" ||
          (part.name !== "shell" && part.name !== "bash") ||
          part.state.status === "streaming"
        )
          return

        const shellID = part.state.metadata?.shellID
        const shell = Predicate.isString(shellID) ? listed.find((item) => item.id === shellID) : undefined
        const command = part.state.input.command
        const progress = part.state.metadata?.output

        const content =
          part.state.status === "completed"
            ? part.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
            : ""

        if (Predicate.isString(shellID)) linked.add(shellID)
        rows.push({
          kind: "shell",
          key: `tool:${message.id}:${part.id}`,
          id: Predicate.isString(shellID) ? shellID : undefined,
          parent: id,
          depth: depth + 1,
          title: Predicate.isString(command) ? command : part.name,
          directory: shell?.cwd ?? info.location.directory,
          mode:
            part.state.input.background === true ||
            (part.state.status === "completed" && part.state.metadata?.status === "running")
              ? "background"
              : "foreground",
          status:
            shell?.status ??
            (part.state.status === "completed" && part.state.metadata?.status === "running"
              ? (completed.get(Predicate.isString(shellID) ? shellID : part.id) ?? "running")
              : part.state.status),
          started: shell?.time.started ?? part.time.ran ?? part.time.created,
          finished:
            shell?.time.completed ?? (part.state.metadata?.status === "running" ? undefined : part.time.completed),
          output: Predicate.isString(progress) ? progress : content,
          info: shell,
        })
      })
    })
    listed.forEach((shell) => {
      if (linked.has(shell.id)) return

      rows.push({
        kind: "shell",
        key: `shell:${shell.id}`,
        id: shell.id,
        parent: id,
        depth: depth + 1,
        title: shell.command,
        directory: shell.cwd,
        mode: "background",
        status: shell.status,
        started: shell.time.started,
        finished: shell.time.completed,
        output: "",
        info: shell,
      })
    })
    input.terminals.forEach((terminal) => {
      if (terminal.sessionID !== id) return

      rows.push({
        kind: "terminal",
        key: `terminal:${terminal.id}`,
        id: terminal.id,
        parent: id,
        depth: depth + 1,
        title: terminal.title,
        info: terminal,
      })
    })
    input.sessions.forEach((child) => {
      if (child.parentID === id) visit(child.id, depth + 1)
    })
  }

  visit(input.root, 0)

  return rows
}

/** The cached family only includes known descendants. Walk paginated child inventories to discover the rest. */
export async function loadFamily(server: ServerRef, root: string, signal: AbortSignal) {
  const first = await server.client.session.get({ sessionID: root })

  if (signal.aborted) return []

  const sessions = [first]
  const seen = new Set([root])

  for (let index = 0; index < sessions.length; index++) {
    const parent = sessions[index]
    let cursor: string | undefined

    do {
      const page = await server.client.session.list({ parentID: parent.id, limit: 100, order: "asc", cursor })

      if (signal.aborted) return []

      page.data.forEach((child) => {
        if (seen.has(child.id)) return

        seen.add(child.id)
        sessions.push(child)
      })
      cursor = page.cursor.next ?? undefined
    } while (cursor)
  }

  sessions.forEach((session) => server.data.session.remember(session))

  return sessions
}
