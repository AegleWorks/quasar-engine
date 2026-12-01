/**
 * DocumentEngine — Windowed Preview Morph (`morphRedRange`)
 *
 * Updates a live preview container in O(log₆₄ B + Δ) per keystroke instead of
 * re-rendering and re-parsing the entire document HTML in O(N):
 *
 *   1. Diff `prevRoot` vs `nextRoot` strictly by reference identity (`===`).
 *      When both roots are backed by persistent `RedSumTree` B-trees, skips
 *      entire untouched subtrees in O(log₆₄ B) via `diffRedSumTrees` without
 *      flattening either tree.
 *   2. Expand the changed window `[lo, hi)` by ±1 sibling to preserve
 *      immediate-neighbor rendering context (`isPrevBlockBoundary`,
 *      `isNextCodeBlock`, etc.).
 *   3. Anchor the DOM span by the two intact bounding blocks (`lo - 1` and
 *      `hi`) using an O(1) `WeakMap<HTMLElement, Map<string, Element>>` index
 *      keyed by `data-node-id`.
 *   4. Render ONLY `[lo, hi)` via `HTMLRenderer.renderChildSlice`, parse ONLY
 *      that tiny HTML fragment in a `<template>`, and reconcile strictly inside
 *      `(startAfter, endBefore)` via `DOMMorpher.morphWindowSpan`.
 */

import { RedNode } from '../Syntax/RedNode'
import type { GreenNode } from '../Syntax/GreenNode'
import { diffRedSumTrees } from '../Syntax/ChildSumTree'
import { HTMLRenderer } from './HTMLRenderer'
import { morphHTML, morphWindowSpan } from './DOMMorpher'

export interface WindowRange {
  readonly lo: number
  readonly hi: number
}

export interface MorphRedRangeOptions {
  /** Renderer used to serialize the changed slice (or full doc on fallback). */
  renderer?: HTMLRenderer
}

export interface MorphRedRangeResult {
  readonly mode: 'noop' | 'window' | 'full'
  readonly lo: number
  readonly hi: number
  readonly total: number
  readonly sliceBytes: number
}

/** Shared stateless default renderer for callers that do not pass one. */
const defaultRenderer = new HTMLRenderer()

/**
 * Per-container O(1) anchor index mapping `data-node-id` → direct child Element.
 *
 * Every lookup validates `el.parentNode === container` so external DOM edits
 * cannot silently return a detached or foreign anchor.
 */
const anchorIndexes = new WeakMap<HTMLElement, Map<string, Element>>()

function hydrateAnchorIndex(container: HTMLElement): Map<string, Element> {
  const map = new Map<string, Element>()
  let cur: Node | null = container.firstChild
  while (cur !== null) {
    if (cur.nodeType === 1) {
      const id = (cur as Element).getAttribute('data-node-id')
      if (id !== null && !map.has(id)) {
        map.set(id, cur as Element)
      }
    }
    cur = cur.nextSibling
  }
  anchorIndexes.set(container, map)
  return map
}

function findAnchor(container: HTMLElement, nodeId: string): Element | null {
  let map = anchorIndexes.get(container)
  if (map !== undefined) {
    const hit = map.get(nodeId)
    if (hit !== undefined && hit.parentNode === container && hit.getAttribute('data-node-id') === nodeId) {
      return hit
    }
  }
  map = hydrateAnchorIndex(container)
  const hit = map.get(nodeId)
  return hit !== undefined && hit.parentNode === container ? hit : null
}

function refreshSpanAnchors(
  container: HTMLElement,
  startAfter: Node | null,
  endBefore: Node | null,
): void {
  const map = anchorIndexes.get(container)
  if (!map) return
  let cur: Node | null = startAfter ? startAfter.nextSibling : container.firstChild
  while (cur !== null && cur !== endBefore) {
    if (cur.nodeType === 1) {
      const id = (cur as Element).getAttribute('data-node-id')
      if (id !== null) map.set(id, cur as Element)
    }
    cur = cur.nextSibling
  }
}

/** Drop the cached anchor index for `container` (e.g., after external DOM resets). */
export function clearWindowedMorphCache(container: HTMLElement): void {
  anchorIndexes.delete(container)
}

function isRedNode(value: RedNode | readonly RedNode[]): value is RedNode {
  return value instanceof RedNode
}

/** Max unexpanded window size where we tighten parser-checkpoint boundaries structurally. */
const MAX_CHECKPOINT_TIGHTEN = 256

function greensEqual(a: GreenNode, b: GreenNode): boolean {
  if (a === b) return true
  if (
    a.kind !== b.kind ||
    a.width !== b.width ||
    a.leadingWidth !== b.leadingWidth ||
    a.trailingWidth !== b.trailingWidth ||
    a.text !== b.text ||
    a.childCount !== b.childCount
  ) {
    return false
  }
  const n = a.childCount
  for (let i = 0; i < n; i++) {
    if (!greensEqual(a.childAt(i)!, b.childAt(i)!)) return false
  }
  return true
}

/**
 * True when two Red subtrees produce 100% byte-identical HTML under every
 * `idMode` (`'none'`, `'blocks'`, `'all'`). Used strictly on the tiny parser
 * checkpoint boundary (<= 256 siblings) after O(log₆₄ B) reference trimming
 * so unchanged neighbors inside a reparsed checkpoint are never re-rendered.
 */
function redSubtreesIdentical(a: RedNode, b: RedNode): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.kind !== b.kind || a.childCount !== b.childCount) return false
  if (a.green !== b.green && !greensEqual(a.green, b.green)) return false
  const n = a.childCount
  for (let i = 0; i < n; i++) {
    if (!redSubtreesIdentical(a.childAt(i)!, b.childAt(i)!)) return false
  }
  return true
}

/**
 * Compute the minimal changed child window `[lo, hi)` (expanded by ±1 block)
 * between `prev` and `next` using reference identity (`===`) first, then
 * tightening unchanged parser-checkpoint boundary blocks in O(checkpoint).
 *
 * Returns:
 *   - `null`   when `prev` and `next` have identical children (no-op).
 *   - `'full'` when there is no shared reference overlap or full churn.
 *   - `{ lo, hi }` (in `next`'s child coordinates) for a windowed update.
 */
export function computeWindow(
  prev: RedNode | readonly RedNode[],
  next: RedNode | readonly RedNode[],
): WindowRange | null | 'full' {
  if (prev === next) return null

  let lo: number
  let prevHi: number
  let nextHi: number
  let prevCount: number
  let nextCount: number
  let getPrev: (i: number) => RedNode | undefined
  let getNext: (i: number) => RedNode | undefined

  if (isRedNode(prev) && isRedNode(next)) {
    const prevTree = prev.redTree
    const nextTree = next.redTree
    if (prevTree !== null && nextTree !== null) {
      const diff = diffRedSumTrees(prevTree, nextTree)
      if (diff === null) return null
      lo = diff.lo
      prevHi = diff.prevHi
      nextHi = diff.nextHi
      prevCount = prevTree.green.count
      nextCount = nextTree.green.count
      getPrev = (i) => prev.childAt(i)
      getNext = (i) => next.childAt(i)
    } else {
      const prevArr = prev.children
      const nextArr = next.children
      return computeArrayWindow(prevArr, nextArr)
    }
  } else {
    const prevArr = isRedNode(prev) ? prev.children : prev
    const nextArr = isRedNode(next) ? next.children : next
    return computeArrayWindow(prevArr, nextArr)
  }

  return finalizeWindow(lo, prevHi, nextHi, prevCount, nextCount, getPrev, getNext)
}

function computeArrayWindow(
  prev: readonly RedNode[],
  next: readonly RedNode[],
): WindowRange | null | 'full' {
  const prevCount = prev.length
  const nextCount = next.length
  const limit = Math.min(prevCount, nextCount)

  let lo = 0
  while (lo < limit && prev[lo] === next[lo]) lo++

  if (lo === prevCount && lo === nextCount) return null

  let prevHi = prevCount
  let nextHi = nextCount
  while (prevHi > lo && nextHi > lo && prev[prevHi - 1] === next[nextHi - 1]) {
    prevHi--
    nextHi--
  }

  return finalizeWindow(
    lo,
    prevHi,
    nextHi,
    prevCount,
    nextCount,
    (i) => prev[i],
    (i) => next[i],
  )
}

function finalizeWindow(
  lo: number,
  prevHi: number,
  nextHi: number,
  prevCount: number,
  nextCount: number,
  getPrev: (i: number) => RedNode | undefined,
  getNext: (i: number) => RedNode | undefined,
): WindowRange | null | 'full' {
  if (lo === prevHi && lo === nextHi) return null

  // No shared reference overlap at all (e.g. `reuseRed` disabled or complete
  // replacement): MUST fall back to full morph, never no-op.
  const sharedPrefix = lo
  const sharedSuffix = nextCount - nextHi
  if (sharedPrefix === 0 && sharedSuffix === 0) {
    return 'full'
  }

  // Full churn in `next`
  if (lo === 0 && nextHi === nextCount && prevHi === prevCount) {
    return 'full'
  }

  // Tighten unchanged blocks that only received fresh RedNode wrappers because
  // they fell inside IncrementalParser's ~2.5KB checkpoint window.
  const span = Math.max(prevHi - lo, nextHi - lo)
  if (span > 1 && span <= MAX_CHECKPOINT_TIGHTEN) {
    while (lo < prevHi && lo < nextHi) {
      const a = getPrev(lo)
      const b = getNext(lo)
      if (!a || !b || !redSubtreesIdentical(a, b)) break
      lo++
    }
    while (prevHi > lo && nextHi > lo) {
      const a = getPrev(prevHi - 1)
      const b = getNext(nextHi - 1)
      if (!a || !b || !redSubtreesIdentical(a, b)) break
      prevHi--
      nextHi--
    }
    if (lo === prevHi && lo === nextHi) return null
  }

  // A rendered block may depend on its immediate sibling. Therefore the
  // invalidation/render window expands by one block in each direction.
  const expandedLo = Math.max(0, lo - 1)
  const expandedHi = Math.min(nextCount, nextHi + 1)

  return { lo: expandedLo, hi: expandedHi }
}

/**
 * Incrementally morph `container` from `prevRoot` to `nextRoot` by rendering
 * and parsing ONLY the changed window of blocks.
 */
export function morphRedRange(
  container: HTMLElement,
  prevRoot: RedNode | null,
  nextRoot: RedNode,
  options?: MorphRedRangeOptions,
): MorphRedRangeResult {
  const total = nextRoot.childCount

  // 1. Same tree reference → instant no-op
  if (prevRoot === nextRoot) {
    return { mode: 'noop', lo: 0, hi: 0, total, sliceBytes: 0 }
  }

  const renderer = options?.renderer ?? defaultRenderer

  // 2. First render or empty container → full morph (`firstChild === null` is O(1),
  //    unlike `childNodes.length` which walks the child linked list in O(B) in JSDOM).
  if (prevRoot === null || container.firstChild === null) {
    const html = renderer.render(nextRoot)
    morphHTML(container, html)
    anchorIndexes.delete(container)
    return { mode: 'full', lo: 0, hi: total, total, sliceBytes: html.length }
  }

  // 3. Compute minimal changed window in O(log₆₄ B) on wide SumTrees
  const win = computeWindow(prevRoot, nextRoot)
  if (win === null) {
    return { mode: 'noop', lo: 0, hi: 0, total, sliceBytes: 0 }
  }
  if (win === 'full') {
    const html = renderer.render(nextRoot)
    morphHTML(container, html)
    anchorIndexes.delete(container)
    return { mode: 'full', lo: 0, hi: total, total, sliceBytes: html.length }
  }

  // 4. Resolve bounding intact DOM anchors in O(1) via `data-node-id`.
  //    If an immediate boundary child is a bare text/newline leaf with no
  //    element anchor in the container, widen by a few siblings to snap onto
  //    the nearest intact element anchor instead of falling back to full morph.
  const MAX_ANCHOR_SNAP = 16
  let sliceLo = win.lo
  let sliceHi = win.hi

  let startAfter: Element | null = null
  for (let steps = 0; sliceLo > 0 && steps <= MAX_ANCHOR_SNAP; steps++) {
    const leftBlock = nextRoot.childAt(sliceLo - 1)
    if (!leftBlock) return fallbackFull(container, nextRoot, renderer)
    const anchor = findAnchor(container, leftBlock.id)
    if (anchor !== null) {
      startAfter = anchor
      break
    }
    sliceLo--
  }
  if (sliceLo > 0 && startAfter === null) {
    return fallbackFull(container, nextRoot, renderer)
  }

  let endBefore: Element | null = null
  for (let steps = 0; sliceHi < total && steps <= MAX_ANCHOR_SNAP; steps++) {
    const rightBlock = nextRoot.childAt(sliceHi)
    if (!rightBlock) return fallbackFull(container, nextRoot, renderer)
    const anchor = findAnchor(container, rightBlock.id)
    if (anchor !== null) {
      endBefore = anchor
      break
    }
    sliceHi++
  }
  if (sliceHi < total && endBefore === null) {
    return fallbackFull(container, nextRoot, renderer)
  }

  // Guard against inverted or colliding anchors in O(Δ) without calling
  // `compareDocumentPosition`, which scans sibling indices in O(B) on wide DOMs.
  if (startAfter !== null && endBefore !== null) {
    if (startAfter === endBefore) {
      return fallbackFull(container, nextRoot, renderer)
    }
    const maxWalk = Math.max(64, (sliceHi - sliceLo) * 8 + 32)
    let probe: Node | null = startAfter.nextSibling
    let steps = 0
    while (probe !== null && probe !== endBefore && steps < maxWalk) {
      probe = probe.nextSibling
      steps++
    }
    if (probe !== endBefore) {
      return fallbackFull(container, nextRoot, renderer)
    }
  }

  // 5. Render ONLY `[sliceLo, sliceHi)` without flattening `nextRoot.children`
  const sliceHTML = renderer.renderChildSlice(nextRoot, sliceLo, sliceHi)

  // 6. Parse ONLY the small fragment and morph strictly inside `(startAfter, endBefore)`
  const template = document.createElement('template')
  template.innerHTML = sliceHTML
  morphWindowSpan(container, startAfter, endBefore, template.content)

  // 7. Keep the O(1) anchor cache current for updated nodes inside the span
  refreshSpanAnchors(container, startAfter, endBefore)

  return {
    mode: 'window',
    lo: sliceLo,
    hi: sliceHi,
    total,
    sliceBytes: sliceHTML.length,
  }
}

function fallbackFull(
  container: HTMLElement,
  nextRoot: RedNode,
  renderer: HTMLRenderer,
): MorphRedRangeResult {
  const html = renderer.render(nextRoot)
  morphHTML(container, html)
  anchorIndexes.delete(container)
  return {
    mode: 'full',
    lo: 0,
    hi: nextRoot.childCount,
    total: nextRoot.childCount,
    sliceBytes: html.length,
  }
}
