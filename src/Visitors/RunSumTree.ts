/**
 * Persistent B-Tree SumTree over BlockPatcher DOM runs (`RunEntry`).
 *
 * Tracks `(blockCount, domCount, entryCount)` per branch with fanout 64
 * (height <= 3 up to 262,144 entries), eliminating all O(B) array copies,
 * index shifts, `root.children` flattens, and `container.childNodes[i]` scans
 * from incremental DOM patching on rich BBCode documents.
 */

import type { RedNode } from '../Syntax/RedNode'

export type RunEntryKind = 'element' | 'text' | 'none'

export interface RunEntry {
  /** Stable key — first block's id (or positional key). */
  key: string
  kind: RunEntryKind
  /** Number of top-level Red blocks covered by this entry (1 for element/none, >=1 for text runs). */
  blockCount: number
  /** Number of live DOM nodes contributed to the container (1 for element/text, 0 for none). */
  domCount: number
  /** Rendered HTML of this entry ('' for none, or '' when body is patched hierarchically). */
  html: string
  /** Keys of all blocks covered by this entry. */
  blockKeys: string[]
  /** First RedNode of this entry. */
  node: RedNode
  /** All RedNodes covered by a merged bare-text run (undefined when `blockCount === 1`). */
  blockNodes?: RedNode[]
  /** Direct reference to the live DOM node in the container (null for 'none'). */
  domNode: Node | null
  /** Verified single literal Text node cache for UTF-16 `replaceData` fast path. */
  literalText?: Text
  /** Direct anchor for single-paragraph text-leaf splicing. */
  textAnchor?: { rank: number; element: Element }
  /** True when the container's body is patched hierarchically without caching its full HTML. */
  hierarchicalBody?: boolean
}

const LEAF_MAX = 64
const BRANCH_MAX = 64

interface RunLeaf {
  readonly isLeaf: true
  readonly height: 0
  readonly entryCount: number
  readonly blockCount: number
  readonly domCount: number
  readonly entries: readonly RunEntry[]
}

interface RunBranch {
  readonly isLeaf: false
  readonly height: number // >= 1
  readonly entryCount: number
  readonly blockCount: number
  readonly domCount: number
  readonly children: readonly RunNode[]
}

type RunNode = RunLeaf | RunBranch

function makeLeaf(entries: readonly RunEntry[]): RunLeaf {
  let blockCount = 0
  let domCount = 0
  for (let i = 0; i < entries.length; i++) {
    blockCount += entries[i].blockCount
    domCount += entries[i].domCount
  }
  return {
    isLeaf: true,
    height: 0,
    entryCount: entries.length,
    blockCount,
    domCount,
    entries,
  }
}

function makeBranch(height: number, children: readonly RunNode[]): RunBranch {
  let entryCount = 0
  let blockCount = 0
  let domCount = 0
  for (let i = 0; i < children.length; i++) {
    const c = children[i]
    entryCount += c.entryCount
    blockCount += c.blockCount
    domCount += c.domCount
  }
  return {
    isLeaf: false,
    height,
    entryCount,
    blockCount,
    domCount,
    children,
  }
}

function buildLeafNodes(entries: readonly RunEntry[]): RunNode[] {
  if (entries.length === 0) return []
  if (entries.length <= LEAF_MAX) return [makeLeaf(entries)]
  const nodes: RunNode[] = []
  for (let i = 0; i < entries.length; i += LEAF_MAX) {
    nodes.push(makeLeaf(entries.slice(i, Math.min(i + LEAF_MAX, entries.length))))
  }
  return nodes
}

function buildBranchNodes(height: number, children: readonly RunNode[]): RunNode[] {
  if (children.length <= BRANCH_MAX) return [makeBranch(height, children)]
  const nodes: RunNode[] = []
  for (let i = 0; i < children.length; i += BRANCH_MAX) {
    nodes.push(makeBranch(height, children.slice(i, Math.min(i + BRANCH_MAX, children.length))))
  }
  return nodes
}

function wrapHeight(nodes: RunNode[], height: number): RunNode {
  let cur = nodes
  let h = height
  while (cur.length > 1) {
    h++
    cur = buildBranchNodes(h, cur)
  }
  return cur[0]
}

function concatPair(left: RunNode, right: RunNode): RunNode[] {
  if (left.isLeaf && right.isLeaf) {
    const total = left.entries.length + right.entries.length
    if (total <= LEAF_MAX) {
      const merged = new Array<RunEntry>(total)
      let w = 0
      for (let i = 0; i < left.entries.length; i++) merged[w++] = left.entries[i]
      for (let i = 0; i < right.entries.length; i++) merged[w++] = right.entries[i]
      return [makeLeaf(merged)]
    }
    return [left, right]
  }

  if (left.height === right.height) {
    const lc = (left as RunBranch).children
    const rc = (right as RunBranch).children
    const seam = concatPair(lc[lc.length - 1], rc[0])
    const combined = new Array<RunNode>(lc.length - 1 + seam.length + rc.length - 1)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < seam.length; i++) combined[w++] = seam[i]
    for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
    return buildBranchNodes(left.height, combined)
  }

  if (left.height > right.height) {
    const lc = (left as RunBranch).children
    const mergedRight = concatPair(lc[lc.length - 1], right)
    const combined = new Array<RunNode>(lc.length - 1 + mergedRight.length)
    let w = 0
    for (let i = 0; i < lc.length - 1; i++) combined[w++] = lc[i]
    for (let i = 0; i < mergedRight.length; i++) combined[w++] = mergedRight[i]
    return buildBranchNodes(left.height, combined)
  }

  const rc = (right as RunBranch).children
  const mergedLeft = concatPair(left, rc[0])
  const combined = new Array<RunNode>(mergedLeft.length + rc.length - 1)
  let w = 0
  for (let i = 0; i < mergedLeft.length; i++) combined[w++] = mergedLeft[i]
  for (let i = 1; i < rc.length; i++) combined[w++] = rc[i]
  return buildBranchNodes(right.height, combined)
}

function concatNodes(left: RunNode | null, right: RunNode | null): RunNode | null {
  if (left === null) return right
  if (right === null) return left
  return wrapHeight(concatPair(left, right), Math.max(left.height, right.height))
}

function splitByEntry(node: RunNode | null, entryIndex: number): [RunNode | null, RunNode | null] {
  if (node === null) return [null, null]
  if (entryIndex <= 0) return [null, node]
  if (entryIndex >= node.entryCount) return [node, null]

  if (node.isLeaf) {
    return [makeLeaf(node.entries.slice(0, entryIndex)), makeLeaf(node.entries.slice(entryIndex))]
  }

  const kids = node.children
  let idx = entryIndex
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    if (idx < c.entryCount) {
      const [midLeft, midRight] = splitByEntry(c, idx)
      const leftPrefix = i > 0 ? (i === 1 ? kids[0] : makeBranch(node.height, kids.slice(0, i))) : null
      const rightCount = kids.length - (i + 1)
      const rightSuffix =
        rightCount > 0 ? (rightCount === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))) : null
      return [concatNodes(leftPrefix, midLeft), concatNodes(midRight, rightSuffix)]
    }
    if (idx === c.entryCount) {
      const left = i === 0 ? kids[0] : makeBranch(node.height, kids.slice(0, i + 1))
      const rem = kids.length - (i + 1)
      const right = rem === 0 ? null : rem === 1 ? kids[i + 1] : makeBranch(node.height, kids.slice(i + 1))
      return [left, right]
    }
    idx -= c.entryCount
  }
  return [node, null]
}

function replaceAtNode(node: RunNode, entryIndex: number, replacement: RunEntry): RunNode {
  if (node.isLeaf) {
    const next = node.entries.slice()
    next[entryIndex] = replacement
    return makeLeaf(next)
  }
  const kids = node.children
  let idx = entryIndex
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]
    if (idx < c.entryCount) {
      const nextKids = kids.slice()
      nextKids[i] = replaceAtNode(c, idx, replacement)
      return makeBranch(node.height, nextKids)
    }
    idx -= c.entryCount
  }
  return node
}

function firstDomNode(node: RunNode): Node | null {
  if (node.domCount === 0) return null
  if (node.isLeaf) {
    const entries = node.entries
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].domCount > 0) return entries[i].domNode
    }
    return null
  }
  const kids = node.children
  for (let i = 0; i < kids.length; i++) {
    if (kids[i].domCount > 0) return firstDomNode(kids[i])
  }
  return null
}

function lastDomNode(node: RunNode): Node | null {
  if (node.domCount === 0) return null
  if (node.isLeaf) {
    const entries = node.entries
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].domCount > 0) return entries[i].domNode
    }
    return null
  }
  const kids = node.children
  for (let i = kids.length - 1; i >= 0; i--) {
    if (kids[i].domCount > 0) return lastDomNode(kids[i])
  }
  return null
}

export interface RunLookupHit {
  entryIndex: number
  entry: RunEntry
  blockStart: number
  domStart: number
}

export class RunSumTree {
  private constructor(private readonly root: RunNode | null) {}

  static empty(): RunSumTree {
    return new RunSumTree(null)
  }

  static fromEntries(entries: readonly RunEntry[]): RunSumTree {
    if (entries.length === 0) return new RunSumTree(null)
    const leaves = buildLeafNodes(entries)
    return new RunSumTree(wrapHeight(leaves, 0))
  }

  get entryCount(): number {
    return this.root?.entryCount ?? 0
  }

  get totalBlocks(): number {
    return this.root?.blockCount ?? 0
  }

  get totalDom(): number {
    return this.root?.domCount ?? 0
  }

  /** First live DOM node tracked by the tree, or null when empty (O(log_64 E)). */
  firstDom(): Node | null {
    return this.root !== null ? firstDomNode(this.root) : null
  }

  /** Last live DOM node tracked by the tree, or null when empty (O(log_64 E)). */
  lastDom(): Node | null {
    return this.root !== null ? lastDomNode(this.root) : null
  }

  /** Locate the entry covering 0-based `blockIndex` in O(log_64 E). */
  findByBlock(blockIndex: number): RunLookupHit | null {
    const root = this.root
    if (root === null || blockIndex < 0 || blockIndex >= root.blockCount) return null
    let node: RunNode = root
    let rem = blockIndex
    let entryIndex = 0
    let blockStart = 0
    let domStart = 0

    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (rem < c.blockCount) {
          node = c
          break
        }
        rem -= c.blockCount
        entryIndex += c.entryCount
        blockStart += c.blockCount
        domStart += c.domCount
      }
    }

    const entries = node.entries
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      if (rem < e.blockCount) {
        return { entryIndex: entryIndex + i, entry: e, blockStart, domStart }
      }
      rem -= e.blockCount
      blockStart += e.blockCount
      domStart += e.domCount
    }
    return null
  }

  /** Retrieve the entry at 0-based `entryIndex` in O(log_64 E). */
  entryAt(entryIndex: number): RunLookupHit | null {
    const root = this.root
    if (root === null || entryIndex < 0 || entryIndex >= root.entryCount) return null
    let node: RunNode = root
    let idx = entryIndex
    let blockStart = 0
    let domStart = 0

    while (!node.isLeaf) {
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (idx < c.entryCount) {
          node = c
          break
        }
        idx -= c.entryCount
        blockStart += c.blockCount
        domStart += c.domCount
      }
    }

    const entries = node.entries
    for (let i = 0; i < idx; i++) {
      blockStart += entries[i].blockCount
      domStart += entries[i].domCount
    }
    return { entryIndex, entry: entries[idx], blockStart, domStart }
  }

  /** Extract entries `[from, to)` in O(log_64 E + (to - from)). */
  sliceEntries(from: number, to: number): RunEntry[] {
    const root = this.root
    if (root === null) return []
    const s = Math.max(0, from)
    const e = Math.min(root.entryCount, to)
    if (e <= s) return []
    const out: RunEntry[] = []
    const collect = (node: RunNode, base: number): void => {
      if (base >= e || base + node.entryCount <= s) return
      if (node.isLeaf) {
        const lo = Math.max(0, s - base)
        const hi = Math.min(node.entries.length, e - base)
        for (let i = lo; i < hi; i++) out.push(node.entries[i])
        return
      }
      let cur = base
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (cur >= e) break
        if (cur + c.entryCount > s) collect(c, cur)
        cur += c.entryCount
      }
    }
    collect(root, 0)
    return out
  }

  /**
   * Return the live DOM node of the first entry at index `>= fromEntry` with `domCount > 0`,
   * or `null` when none exists. Runs in O(log_64 E) by skipping `domCount === 0` subtrees.
   */
  findNextDomNode(fromEntry: number): Node | null {
    const root = this.root
    if (root === null || fromEntry >= root.entryCount || root.domCount === 0) return null
    const start = Math.max(0, fromEntry)
    const search = (node: RunNode, base: number): Node | null => {
      if (node.domCount === 0 || base + node.entryCount <= start) return null
      if (base >= start) return firstDomNode(node)
      if (node.isLeaf) {
        const entries = node.entries
        for (let i = Math.max(0, start - base); i < entries.length; i++) {
          if (entries[i].domCount > 0) return entries[i].domNode
        }
        return null
      }
      let cur = base
      const kids = node.children
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i]
        if (cur + c.entryCount > start && c.domCount > 0) {
          const found = search(c, cur)
          if (found !== null) return found
        }
        cur += c.entryCount
      }
      return null
    }
    return search(root, 0)
  }

  /** Replace a single entry at `entryIndex` in O(log_64 E). */
  replaceAt(entryIndex: number, replacement: RunEntry): RunSumTree {
    if (this.root === null || entryIndex < 0 || entryIndex >= this.root.entryCount) return this
    return new RunSumTree(replaceAtNode(this.root, entryIndex, replacement))
  }

  /** Replace entries `[fromEntry, toEntry)` with `replacement` in O(log_64 E + replacement.length). */
  splice(fromEntry: number, toEntry: number, replacement: readonly RunEntry[]): RunSumTree {
    const [prefix, rest] = splitByEntry(this.root, fromEntry)
    const [, suffix] = splitByEntry(rest, toEntry - fromEntry)
    const mid = replacement.length > 0 ? wrapHeight(buildLeafNodes(replacement), 0) : null
    return new RunSumTree(concatNodes(concatNodes(prefix, mid), suffix))
  }

  /** Flatten all entries to an array (cold path only). */
  toArray(): RunEntry[] {
    const root = this.root
    if (root === null) return []
    const out = new Array<RunEntry>(root.entryCount)
    let w = 0
    const visit = (node: RunNode): void => {
      if (node.isLeaf) {
        for (let i = 0; i < node.entries.length; i++) out[w++] = node.entries[i]
        return
      }
      for (let i = 0; i < node.children.length; i++) visit(node.children[i])
    }
    visit(root)
    return out
  }
}
