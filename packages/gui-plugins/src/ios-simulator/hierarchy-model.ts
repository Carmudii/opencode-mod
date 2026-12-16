import type { Component } from "./review-evidence"

type Identity = Pick<Component, "label" | "identifier" | "role">

export type HierarchyElement = Identity &
  Pick<Component, "path" | "ancestors"> &
  Partial<Pick<Component, "width" | "height">>

export interface ElementNode extends Identity {
  key: string
  kind?: "instances" | "branch"
  index?: number
  occurrence?: number
  parent?: ElementNode
  children: ElementNode[]
}

export function hierarchy(elements: ReadonlyArray<HierarchyElement>, native = false) {
  const roots: ElementNode[] = []
  const nodes = new Map<string, ElementNode>()
  const anonymous = { label: "", identifier: "", role: "" }

  function insert(key: string, identity: Identity, parent?: ElementNode) {
    let node = nodes.get(key)

    if (!node) {
      node = { ...identity, key, parent, children: [] }
      nodes.set(key, node)
      ;(parent ? parent.children : roots).push(node)
    }

    return node
  }

  for (const [index, element] of elements.entries()) {
    let parent: ElementNode | undefined

    if (native) {
      const key = element.path ? "root/" + element.path.join("/") : "item/" + index
      nodes.set(key, {
        index,
        key,
        label: element.label,
        identifier: element.identifier,
        role: element.role,
        children: [],
      })
      continue
    }

    if (element.path) {
      for (let depth = 0; depth < element.path.length; depth++) {
        const prefix = element.path.slice(0, depth).join("/")
        const key = "root/" + prefix
        parent = insert(key, element.ancestors?.find((ancestor) => ancestor.path.length === depth) ?? anonymous, parent)
      }
    }

    const key = element.path ? "root/" + element.path.join("/") : "item/" + index
    const node = insert(key, element, parent)
    Object.assign(node, { index, label: element.label, identifier: element.identifier, role: element.role })
  }

  if (native) {
    for (const node of nodes.values()) {
      node.parent = nodes.get(node.key.slice(0, node.key.lastIndexOf("/")))
      ;(node.parent ? node.parent.children : roots).push(node)
    }
  }
  // Two AX targets may share both their label and identifier. Keep the raw path visible for those rows.

  for (const siblings of [roots, ...Array.from(nodes.values(), (node) => node.children)]) {
    if (native) siblings.sort((a, b) => (elements[a.index!].path?.at(-1) ?? 0) - (elements[b.index!].path?.at(-1) ?? 0))
    const counts = new Map<string, number>()
    const identity = (node: ElementNode) => JSON.stringify([node.label, node.identifier, node.role])

    for (const node of siblings) counts.set(identity(node), (counts.get(identity(node)) ?? 0) + 1)

    const seen = new Map<string, number>()

    for (const node of siblings) {
      const key = identity(node)

      if (node.index === undefined || (counts.get(key) ?? 0) < 2) continue
      node.occurrence = (seen.get(key) ?? 0) + 1
      seen.set(key, node.occurrence)
    }
  }

  return { roots, nodes }
}

// A display projection. Measured rows keep their original key and snapshot index.
export function focusedHierarchy(raw: ReturnType<typeof hierarchy>, keep?: number) {
  const roots: ElementNode[] = []
  const nodes = new Map<string, ElementNode>()

  function add(node: ElementNode, parent?: ElementNode) {
    const copy: ElementNode = { ...node, parent, children: [] }
    nodes.set(copy.key, copy)
    ;(parent ? parent.children : roots).push(copy)

    return copy
  }

  function walk(siblings: ElementNode[], parent?: ElementNode) {
    const namedSibling = !parent && siblings.some((node) => node.label || node.identifier)
    let examined = 0

    for (let i = 0; i < siblings.length; i++) {
      const node = siblings[i]
      // Group consecutive leaf targets sharing an explicit identifier, only within
      // their actual parent. The group is never selectable as a runtime element.
      let end = i + 1

      if (i >= examined && node.identifier && !node.role && !node.children.length)
        while (
          end < siblings.length &&
          siblings[end].identifier === node.identifier &&
          !siblings[end].role &&
          !siblings[end].children.length
        )
          end++
      examined = Math.max(examined, end)

      if (end > i + 1 && siblings.slice(i, end).some((member) => !member.label && !member.role)) {
        const members = siblings.slice(i, end)
        const labels = new Set(members.flatMap((n) => (n.label ? [n.label] : [])))

        const group = add(
          {
            key: "instances/" + node.key,
            identifier: node.identifier,
            label: labels.size === 1 ? members.find((n) => n.label)!.label : "",
            role: "",
            children: [],
            kind: "instances",
          },
          parent,
        )

        for (const [index, member] of members.entries()) add({ ...member, occurrence: index + 1 }, group)
        i = end - 1
        continue
      }

      const anonymous = !node.label && !node.identifier && /^(?:|container|group|axgroup)$/i.test(node.role)
      const neutral = anonymous && !parent && node.children.length && namedSibling
      const pinned = node.index !== undefined && node.index === keep

      if (!pinned && !neutral && anonymous && node.children.length) {
        walk(node.children, parent)
        continue
      }

      if (
        !pinned &&
        !node.children.length &&
        node.label &&
        node.label === node.parent?.label &&
        node.parent.identifier &&
        !node.identifier &&
        !node.role
      )
        continue
      const copy = add(neutral ? { ...node, kind: "branch" } : node, parent)
      walk(node.children, copy)
    }
  }

  walk(raw.roots)

  return { nodes, roots }
}

// AX paths shift when a sibling appears. Only a unique, named identity
// can carry a branch preference across paths. Never use this for actions.
export function branchKeys(tree: ReturnType<typeof hierarchy>) {
  const counts = new Map<string, number>()

  for (const node of tree.nodes.values()) {
    if (node.identifier) counts.set(node.identifier, (counts.get(node.identifier) ?? 0) + 1)
  }

  return (node: ElementNode) => {
    const path = counts.get(node.identifier) === 1 ? undefined : node.key

    return JSON.stringify([path, node.identifier, node.label, node.role, node.kind])
  }
}

export function visibleNodes(
  tree: ReturnType<typeof hierarchy>,
  expanded: ReadonlySet<string>,
  query: string,
  file?: (index: number) => string | undefined,
  containerLabel = "Container",
) {
  const search = query.trim().toLocaleLowerCase()
  const visible = new Map<string, boolean>()

  if (search)
    for (const node of tree.nodes.values()) {
      const text = [
        node.key,
        node.label || (!node.role && !node.identifier ? containerLabel : ""),
        node.identifier,
        node.role,
        node.index === undefined ? undefined : file?.(node.index),
      ]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()

      if (text.includes(search)) {
        visible.set(node.key, true)
        let current = node.parent

        while (current && !visible.has(current.key)) {
          visible.set(current.key, false)
          current = current.parent
        }
      }
    }

  const rows: { node: ElementNode; depth: number; matched: boolean }[] = []

  function walk(nodes: readonly ElementNode[], depth: number) {
    for (const node of nodes) {
      if (search && !visible.has(node.key)) continue
      rows.push({ node, depth, matched: visible.get(node.key) === true })

      if (search || expanded.has(node.key)) walk(node.children, depth + 1)
    }
  }

  walk(tree.roots, 1)

  return rows
}
