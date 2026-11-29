import type { GreenNode } from '../Syntax/GreenNode'
import type { RedNode } from '../Syntax/RedNode'

interface ChildSplice {
  from: number
  oldTo: number
  newTo: number
}

/** Top-level children replaced by a parser splice, in both tree versions. */
export interface BlockSplice extends ChildSplice {
  /** Exact child edit inside a single top-level block. */
  children?: ChildSplice
}

const edits = new WeakMap<RedNode, BlockSplice & { previous: GreenNode }>()
const windows = new WeakMap<RedNode, BlockWindow>()

export interface BlockWindow {
  from: number
  to: number
}

/** A painted root can expose only these children of its real parser root. */
export function registerBlockWindow(slice: RedNode, root: RedNode, from: number, to: number): void {
  windows.set(slice, { from, to })
  const edit = edits.get(root)
  if (edit !== undefined) edits.set(slice, edit)
}

export function getBlockWindow(root: RedNode): BlockWindow | undefined {
  return windows.get(root)
}

export function recordBlockSplice(root: RedNode, previous: GreenNode, splice: BlockSplice): void {
  edits.set(root, { ...splice, previous })
}

export function getBlockSplice(root: RedNode, previous: GreenNode | null): BlockSplice | undefined {
  const edit = edits.get(root)
  return edit?.previous === previous ? edit : undefined
}

export function getMountedBlockSplice(
  root: RedNode,
  previous: GreenNode | null,
  painted: BlockWindow | undefined,
): BlockSplice | undefined {
  const edit = getBlockSplice(root, previous)
  const window = getBlockWindow(root)
  if (!window) return painted ? undefined : edit
  if (!edit || !painted) return undefined
  const delta = edit.newTo - edit.oldTo
  if (edit.oldTo <= painted.from && window.from === painted.from + delta && window.to === painted.to + delta) {
    return { from: 0, oldTo: 0, newTo: 0 }
  }
  if (painted.from !== window.from) return undefined

  // The viewport can follow the old suffix across a structural edit.
  if (delta !== 0 && window.to === painted.to + delta && edit.from >= painted.from && edit.oldTo <= painted.to) {
    return { from: edit.from - window.from, oldTo: edit.oldTo - window.from, newTo: edit.newTo - window.from, children: edit.children }
  }
  if (painted.to !== window.to) return undefined

  // Edits to the right cannot shift the mounted indices. Elsewhere only a
  // same-count splice leaves the membership of this window known.
  if (edit.from >= window.to) return { from: 0, oldTo: 0, newTo: 0 }
  if (delta !== 0) return undefined
  const local = (index: number) => Math.min(window.to, Math.max(window.from, index)) - window.from
  const from = local(edit.from)
  const to = local(edit.newTo)
  return { from, oldTo: to, newTo: to, children: from < to ? edit.children : undefined }
}
