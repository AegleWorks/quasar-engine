/**
 * DocumentEngine — BlockPatcher
 *
 * Incremental rendering for the HTML preview.
 *
 * The naive path — `renderToHTML(root)` + `morphHTML(container, html)` on every
 * keystroke — re-serializes the ENTIRE document to a string and, worse, makes
 * the browser re-parse that whole string (`template.innerHTML`) even when only
 * one character changed. Profiled on an 18.5 KB document: `morphHTML` ≈ 29.8 ms
 * per keystroke, of which ~27 ms is the full-HTML parse (morph ≈ baseline
 * `innerHTML=`). The parser itself is ~0.5 ms.
 *
 * This module makes the DOM update O(changed block) instead of O(document):
 *
 *   - The document's top-level children are the independent "blocks".
 *   - With stable `data-node-id`s (see `preserveNodeIds`) a block that did not
 *     change renders to the SAME html string, or is even the SAME RedNode
 *     object (red-subtree reuse). Either way we can detect "unchanged" without
 *     touching the DOM.
 *   - Only changed blocks are re-rendered and re-morphed, in place, keyed by
 *     their element.
 *   - Structural edits — a block inserted, removed or reordered (Enter,
 *     backspace between blocks, moving a block in the visual builder) — are
 *     reconciled BY KEY too. The stable ids let us insert/remove/move ONLY the
 *     affected elements, so every untouched block keeps its DOM identity and
 *     runtime state (an open `<details>`, media playback). When the edit
 *     script adds more blocks than the previous document had (a whole new
 *     document patched into the same container, ids regenerated en masse) we
 *     fall back to a full rebuild: one `innerHTML` parse beats N per-block
 *     ones.
 *
 * DOM alignment — "runs": a top-level block may render to an element, to a
 * bare text node (`text`, osu `spacing`/`empty_line` quirks) or to nothing
 * (`''`, an empty text leaf). Two adjacent bare-text blocks are merged into a
 * single text node by the HTML parser, so a block↔node 1:1 pairing would
 * silently misalign after such a merge. The reconciliation therefore works on
 * RUNS: consecutive bare-text blocks form one "text run" that maps to exactly
 * one text node (mirroring the parser), and element blocks are their own runs.
 * The run list is the exact 1:1 mirror of `container.childNodes`.
 */

import { RedNode } from '../Syntax/RedNode'
import type { GreenNode } from '../Syntax/GreenNode'
import { isPlainBlock, isPlainDocument } from '../Syntax/PlainBlocks'
import { getBlockWindow, getMountedBlockSplice, type BlockSplice, type BlockWindow } from '../Incremental/BlockSplice'
import { HTMLRenderer } from './HTMLRenderer'
import { morphHTML, morphTemplateElement } from './DOMMorpher'
import { patchEditableRun } from './EditableRunPatch'
import { isNewlineNode } from './terminalLine'
import type { TextChangeRange } from '../Incremental/ChangeTracker'

export interface PatchBlocksOptions {
  /** Renderer used to serialize blocks. Defaults to a shared HTMLRenderer. */
  renderer?: HTMLRenderer
  /** Called when a block fails to morph; the caller can log it. */
  onError?: (err: unknown) => void
  /**
   * The source range of the edit that produced `rootNode`, if known.
   *
   * Lets the patcher reconcile ONLY the runs overlapping the edit (O(edit))
   * instead of walking the whole document — the difference between ~2ms and
   * ~100ms per keystroke on a 500k-character document. Coordinates are in
   * new-source space with the old end kept separately; see `TextChangeRange`.
   * When omitted, the patcher falls back to the full keyed reconcile — and it
   * also reads the range attached to the root by `DocumentModel`. `null`
   * says "no range" outright — the full keyed reconcile, whatever the root
   * carries (a view that skipped versions cannot trust the last edit's range).
   */
  change?: TextChangeRange | null
  /**
   * Minimum top-level blocks for the windowed path to run; below it the full
   * keyed walk is cheaper than the windowed bookkeeping. Defaults to
   * `MIN_WINDOWED_BLOCKS` (200). Tests force `0` to exercise the windowed
   * path on small documents.
   */
  minWindowedBlocks?: number
  /** If true, forces a full rebuild of the container instead of incremental patching. */
  forceRebuild?: boolean
}

export interface PatchBlocksStats {
  /** Which path was taken. */
  mode: 'full' | 'blocks'
  /** Number of top-level blocks. */
  total: number
  /** Blocks whose DOM was actually updated (0 = nothing changed). */
  patched: number
  /** True when the windowed (O(edit)) reconcile ran, not the full keyed walk. */
  windowed?: boolean
}

/** How a top-level block renders: an element, bare text, or nothing. */
type RunKind = 'element' | 'text' | 'none'

/** A DOM-level unit: one element block, or consecutive bare-text blocks. */
interface PatchRun {
  /** Stable key — the first block's id. */
  key: string
  kind: 'element' | 'text'
  /** Rendered output of the whole run (concatenated for text runs). */
  html: string
  /** Block keys composing the run (1 for element runs). */
  blockKeys: string[]
  /** The run's first block, for content morphing. */
  node: RedNode
  /**
   * Block-list indices spanned by the run (`blockTo` exclusive), used by the
   * windowed reconcile to locate runs by CHURN (block identity) instead of
   * source spans — spans would force a lazy-shift materialization on every
   * displaced block (see `RedNode.setStart`).
   */
  blockFrom: number
  blockTo: number
}

interface PatchCache {
  /** Ordered block keys from the previous patch. */
  lastKeys: string[]
  /**
   * Accumulated set of every block key ever patched into this container.
   *
   * Used by the `added` heuristic in `patchBlocksInto` WITHOUT rebuilding a
   * Set from `lastKeys` on every keystroke. Growing it (new keys get added as
   * they appear) keeps the guard O(keys) but with a plain `has` per block
   * (~µs) instead of an 80k-entry Set construction (~80ms on the big doc).
   * It is deliberately cumulative: a key that disappears from the doc stays
   * in the set, which is exactly right — the heuristic only asks "was this
   * key ever here?" for the previous document, and stale-but-true entries
   * only ever make `added` smaller, never larger. It is rebuilt when it
   * grows past 2× the live document (see the prune in `reconcileKeyed`).
   */
  lastKeySet: Set<string>
  /** Last RedNode per block key — reference equality skips unchanged blocks. */
  lastNode: Map<string, RedNode>
  /** Last rendered html per block key. */
  lastHtml: Map<string, string>
  /** Last render classification per block key. */
  lastClass: Map<string, RunKind>
  /** Ordered runs from the previous patch — the 1:1 mirror of childNodes. */
  lastRuns: PatchRun[]
  renderedRoot: GreenNode | null
  renderedWindow?: BlockWindow
  renderer: HTMLRenderer | null
  sourceStart: number
  plainRenderer: HTMLRenderer | null
  idMode: typeof HTMLRenderer.idMode
}

const caches = new WeakMap<HTMLElement, PatchCache>()

/**
 * ¿Está encendido el volcado verboso? (`globalThis.__BP_DEBUG__ = true`)
 *
 * Imprime por consola el detalle de la reconciliación por ventana. Es caro:
 * sirve para leer un caso a mano, NO para medir con él encendido.
 */
function BP_DEBUG(): boolean {
  return (globalThis as { __BP_DEBUG__?: boolean }).__BP_DEBUG__ === true
}

/**
 * Deja constancia de POR QUÉ `patchBlocksInto` tomó el camino que tomó, en
 * `globalThis.__BP_LAST__` (`globalThis.__BP_TRACE__ = true` para encenderlo).
 *
 * Va aparte del volcado verboso a propósito: esta traza es UNA asignación por
 * parcheo, así que se puede dejar encendida MIENTRAS SE MIDE sin falsear la
 * medida, que es justo cuando hace falta.
 *
 * Existe porque "¿por qué esto no usó el camino incremental?" es cara de
 * contestar desde fuera: el bundle está minificado, `patchBlocksInto` devuelve
 * `mode` pero no el motivo, y quien lo llama (el preview) tira las
 * estadísticas. Diagnosticar la caída a `fullRebuild` por tecla en el
 * documento de 547 KB costó desminificar a mano una función dentro de una
 * línea de 75.000 caracteres; con esto se lee `__BP_LAST__` y ya está.
 *
 * Coste apagada: una comparación de identidad por parcheo.
 */
function bpTrace(reason: Record<string, unknown>): void {
  if ((globalThis as { __BP_TRACE__?: boolean }).__BP_TRACE__ === true) {
    ;(globalThis as { __BP_LAST__?: unknown }).__BP_LAST__ = reason
  }
}

/**
 * Evict `container` from the patch cache so the next patch rebuilds afresh.
 */
export function clearPatchCache(container: HTMLElement): void {
  // Contador de invalidaciones bajo la misma traza barata: "cuántas veces se
  // tira la caché por pulsación" es la pregunta que destapó el fullRebuild por
  // tecla, y no se puede contestar desde fuera del módulo.
  if ((globalThis as { __BP_TRACE__?: boolean }).__BP_TRACE__ === true) {
    const g = globalThis as { __BP_CLEARS__?: number }
    g.__BP_CLEARS__ = (g.__BP_CLEARS__ ?? 0) + 1
  }
  caches.delete(container)
}

const defaultRenderer = new HTMLRenderer()

function getCache(container: HTMLElement): PatchCache {
  let cache = caches.get(container)
  if (!cache) {
    cache = {
      lastKeys: [],
      lastKeySet: new Set(),
      lastNode: new Map(),
      lastHtml: new Map(),
      lastClass: new Map(),
      lastRuns: [],
      renderedRoot: null,
      renderer: null,
      sourceStart: 0,
      plainRenderer: null,
      idMode: HTMLRenderer.idMode,
    }
    caches.set(container, cache)
  }
  return cache
}

/** Stable key for a top-level block: its node id, or a positional one when id-less. */
function blockKey(node: RedNode, index: number): string {
  return node.id ?? `__block_${index}`
}

/**
 * Blocks whose HTML is NOT a function of the node alone.
 *
 * A newline leaf renders `<br>` or nothing depending on which tags surround
 * it — `[/box]\n` loses the newline, `text\n` keeps it (see
 * `HTMLRenderer.isNewlineSwallowed`). The block cache is keyed by node
 * identity, so reordering blocks without touching them keeps every id and
 * every cached fragment while changing what the newlines between them mean.
 * Re-rendering them unconditionally costs a couple of sibling hops and keeps
 * the patched DOM equal to a full render, which is the whole contract.
 */
function isContextSensitive(node: RedNode): boolean {
  if (isNewlineNode(node)) return true
  if (node.kind !== 'paragraph') return false
  // `[b]a⏎[/b]`: whether its last newline ends the document (`terminalLines`)
  // depends on what comes after the paragraph.
  for (let d: RedNode | undefined = node; d; d = d.children[d.children.length - 1]) {
    if (isNewlineNode(d)) return true
  }
  return false
}

/**
 * A run's HTML parsed to more (or fewer) than one DOM node.
 *
 * Everything here rests on runs mirroring `childNodes` 1:1, and the HTML parser
 * can break that: it reshapes malformed markup. osu! pairing can leave a
 * `[*]` item at the top level, whose `<li>` holds another `<li>` — parsed, that
 * is several sibling nodes, not one. Taking the first and dropping the rest
 * lost content silently. Such a document can only be rendered whole, so the
 * reconciles bail to `fullRebuild` on this (without `onError`: nothing failed),
 * and the desync guard in `patchBlocksInto` keeps it there on later patches,
 * since the container then holds more nodes than there are runs.
 */
class ReshapedRunError extends Error {}

/** Build a DOM node from an HTML fragment, decoding entities. */
function nodeFromHtml(html: string): Node {
  // Let the HTML parser handle markup, entities, line endings and malformed
  // UTF-16. In Unicode mode the surrogate range matches only unpaired units.
  if (html !== '' && !/[<&\r\0\uD800-\uDFFF]/u.test(html)) return document.createTextNode(html)
  const t = document.createElement('template')
  t.innerHTML = html
  if (t.content.childNodes.length !== 1) throw new ReshapedRunError()
  return t.content.firstChild as Node
}

/**
 * Classify a block's rendered output. Bare text starts with a non-`<` char
 * (escaped entities never emit `<`), elements start with `<`, and `''` emits
 * nothing. The HTML parser merges adjacent bare-text nodes, which is exactly
 * why they are grouped into runs.
 */
function classifyHtml(html: string): RunKind {
  if (html === '') return 'none'
  return html.charCodeAt(0) === 60 /* < */ ? 'element' : 'text'
}

/**
 * Block kinds whose rendered element wraps its children in a renderer-added
 * structure (not present in the red tree), so morphing the element's inner
 * content via `renderChildren` would destroy it:
 *
 *   - `code` → `<pre><code>…</code></pre>` (the `<code>` is added by the
 *     renderer; `renderChildren` only yields the raw text)
 *   - `svg` → `<svg><foreignObject><div>…</div></foreignObject></svg>`
 *   - `imagemap` → a container with an `<img>` and clickable areas
 *
 * These must be replaced outright when their content changes — they carry no
 * runtime state worth preserving, so replacement is free.
 */
/** Can the element's inner content be safely updated via `renderChildren`? */
function canMorphInPlace(node: RedNode): boolean {
  return node.kind !== 'code' && node.kind !== 'svg' && node.kind !== 'imagemap'
}

/**
 * First tag of a rendered block html (`<h2 …>` → `H2`), or null when the
 * output is bare text or empty (never passed here — those go the replace
 * path). The tag check exists because `morphHTML` only patches CONTENT: it
 * cannot change the element's tag. When a block's kind changes in place (an
 * `empty_line` morphing into a `heading` at the same top-level slot keeps the
 * same node id via positional id-preservation), morphing the old `<br>` with
 * the heading's inner text silently drops the element — the heading vanishes.
 * Comparing tags (O(1)) sends those to the replace path instead.
 */
function renderedTag(html: string): string | null {
  if (html.charCodeAt(0) !== 60 /* < */) return null
  const m = /^<([a-zA-Z][\w-]*)/.exec(html)
  return m ? m[1].toUpperCase() : null
}

/**
 * Decide whether a run's element can be morphed in place (content-only) or
 * must be replaced outright. Shared by the full and windowed reconciles so a
 * tag change (kind change at a stable slot) behaves identically on both paths.
 */
function shouldMorphInPlace(
  element: Element,
  run: PatchRun,
): boolean {
  return (
    run.kind === 'element' &&
    !!run.node.id &&
    canMorphInPlace(run.node) &&
    renderedTag(run.html) === element.tagName
  )
}

const PLAIN_PARAGRAPH = /^<span(?: data-node-id="(n\d+)")? class="bb-paragraph">([^<&\r\0\uD800-\uDFFF]+)<\/span>$/u

/**
 * The renderer's plain paragraph is one text node. Check the live DOM too:
 * interactive classes or changes made by the host still need a full morph.
 */
function patchPlainParagraph(element: Element, before: string, after: string): boolean {
  const next = PLAIN_PARAGRAPH.exec(after)
  if (next === null || next[0].length !== after.length) return false
  const previous = PLAIN_PARAGRAPH.exec(before)
  if (previous === null || (previous[1] === undefined) !== (next[1] === undefined)) return false
  const text = element.firstChild
  if (text === null || text !== element.lastChild || text.nodeType !== 3 || element.outerHTML !== before) return false

  if (next[1] !== undefined && next[1] !== previous[1]) element.setAttribute('data-node-id', next[1])
  if (text.nodeValue !== next[2]) text.nodeValue = next[2]
  return true
}

function updateRunContent(container: HTMLElement, element: Node, run: PatchRun, renderer: HTMLRenderer, previous?: PatchRun): void {
  if (element.nodeType === 1) {
    const current = element as Element
    if (shouldMorphInPlace(current, run)) {
      if (previous?.node.kind === 'paragraph' && run.node.kind === 'paragraph' &&
        patchPlainParagraph(current, previous.html, run.html)) return
      if (previous && renderer.supportsEditableRunPatches() &&
        patchEditableRun(container, current, previous.html, run.html)) return
      const next = nodeFromHtml(run.html)
      if (next.nodeType === 1 && (next as Element).tagName === current.tagName) {
        morphTemplateElement(current, next as Element)
      } else {
        container.replaceChild(next, current)
      }
      return
    }
  }
  container.replaceChild(nodeFromHtml(run.html), element)
}

/**
 * Hand each brand-new run the orphaned old run that held its slot, so the
 * reconcile morphs the old element instead of inserting a fresh one.
 *
 * The incremental parser rebuilds the block under an edit — and every ancestor
 * on the path down to it — as new red nodes with new ids. So a keystroke inside
 * a block made that block's run look brand new: its element was replaced whole,
 * paying a full parse of its HTML plus a relayout of the whole subtree (5.2 ms
 * + 3.7 ms per keystroke in the largest block of the 547 KB fixture, measured in
 * Chromium), and every bit of runtime state went with it — an open `<details>`
 * closed on every keystroke typed inside it.
 *
 * Pairs are made in order, only inside the same gap between surviving runs,
 * and only when `shouldMorphInPlace` accepts the old element for the new run,
 * so a morph is always a content update of the same kind of element. The walk
 * still positions every element, so a pair that turns out to sit elsewhere
 * costs a move, never a wrong DOM.
 *
 * Returns old-run index → the new run that adopts it.
 */
function adoptOrphanRuns(
  oldRuns: readonly PatchRun[],
  oldNodeAt: (index: number) => Node | null | undefined,
  newRuns: readonly PatchRun[],
  isOldSurvivor: (run: PatchRun) => boolean,
  isNewSurvivor: (run: PatchRun) => boolean,
): Map<number, PatchRun> {
  const pairs = new Map<number, PatchRun>()
  const orphansByGap = new Map<number, number[]>()
  let gap = 0
  for (let i = 0; i < oldRuns.length; i++) {
    if (isOldSurvivor(oldRuns[i])) {
      gap++
      continue
    }
    let orphans = orphansByGap.get(gap)
    if (!orphans) orphansByGap.set(gap, (orphans = []))
    orphans.push(i)
  }
  if (orphansByGap.size === 0) return pairs

  gap = 0
  let taken = 0
  for (let j = 0; j < newRuns.length; j++) {
    const run = newRuns[j]
    if (isNewSurvivor(run)) {
      gap++
      taken = 0
      continue
    }
    const orphans = orphansByGap.get(gap)
    if (!orphans || taken >= orphans.length) continue
    const oldIndex = orphans[taken]
    const element = oldNodeAt(oldIndex)
    if (element && element.nodeType === 1 && shouldMorphInPlace(element as Element, run)) {
      pairs.set(oldIndex, run)
      taken++
    }
  }
  return pairs
}

/** Group the block list into the DOM runs described by its rendered output. */
function buildRuns(
  blocks: readonly RedNode[],
  keys: string[],
  getHtml: (node: RedNode, key: string) => { html: string; kind: RunKind },
): PatchRun[] {
  const runs: PatchRun[] = []
  let textRun: PatchRun | null = null
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i]
    const key = keys[i]
    const { html, kind } = getHtml(node, key)
    if (kind === 'none') continue
    if (kind === 'element') {
      textRun = null
      runs.push({ key, kind, html, blockKeys: [key], node, blockFrom: i, blockTo: i + 1 })
    } else if (textRun) {
      textRun.html += html
      textRun.blockKeys.push(key)
      textRun.blockTo = i + 1
    } else {
      textRun = { key, kind, html, blockKeys: [key], node, blockFrom: i, blockTo: i + 1 }
      runs.push(textRun)
    }
  }
  return runs
}

function firstRun(runs: readonly PatchRun[], matches: (run: PatchRun) => boolean): number {
  let lo = 0
  let hi = runs.length
  while (lo < hi) {
    const middle = lo + Math.floor((hi - lo) / 2)
    if (matches(runs[middle])) hi = middle
    else lo = middle + 1
  }
  return lo
}

function recordSnapshot(cache: PatchCache, root: RedNode, renderer: HTMLRenderer): void {
  cache.renderedRoot = root.green
  cache.renderedWindow = getBlockWindow(root)
  cache.renderer = renderer
  cache.sourceStart = root.range.start + root.green.leadingWidth
  cache.idMode = HTMLRenderer.idMode
  const window = cache.renderedWindow
  const count = window ? window.to - window.from : root.childCount
  cache.plainRenderer = root.kind === 'document' && (window || count >= MIN_WINDOWED_BLOCKS) &&
    cache.lastRuns.length === count && renderer.supportsPlainBlockSplices() &&
    isPlainDocument(root.green)
    ? renderer : null
}

function updateSparseRun(cache: PatchCache, before: PatchRun, after: PatchRun): void {
  if (before.key !== after.key) {
    cache.lastNode.delete(before.key)
    cache.lastHtml.delete(before.key)
    cache.lastClass.delete(before.key)
    cache.lastKeySet.delete(before.key)
  }
  cache.lastRuns[after.blockFrom] = after
  cache.lastKeys[after.blockFrom] = after.key
  cache.lastNode.set(after.key, after.node)
  cache.lastHtml.set(after.key, after.html)
  cache.lastClass.set(after.key, 'element')
  cache.lastKeySet.add(after.key)
}

/** Reconcile a literal line edit without rendering its alignment block in full. */
function patchEditedLines(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache, splice: BlockSplice,
): PatchBlocksStats | null {
  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (!splice.children || cache.renderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    count !== cache.lastRuns.length || splice.newTo !== splice.from + 1) return null
  const i = splice.from
  const index = i + (window?.from ?? 0)
  const oldNode = cache.renderedRoot?.childAt(index)
  const node = root.childAt(index)
  const before = cache.lastRuns[i]
  const element = container.childNodes[i]
  if (!oldNode || !node || oldNode.kind !== node.kind || element?.nodeType !== 1 ||
    before?.kind !== 'element' || before.blockFrom !== i || before.blockTo !== i + 1) return null
  const oldLines = getBlockWindow(before.node)
  const newLines = getBlockWindow(node)
  if (oldLines?.from !== newLines?.from || oldLines?.to !== newLines?.to ||
    (newLines && splice.children.oldTo !== splice.children.newTo)) return null

  const fragment = renderer.renderEditedLines(node, oldNode, before.html, before.key, splice.children)
  if (fragment === null || !patchEditableRun(container, element as Element, before.html, fragment.html, fragment)) return null
  const key = blockKey(node, i)
  updateSparseRun(cache, before, { ...before, node, key, html: fragment.html, blockKeys: [key] })
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched: 1, windowed: true }
}

/** Replace a verified interval of independent element runs, leaving its DOM anchors intact. */
function splicePlainRuns(
  container: HTMLElement, root: RedNode, renderer: HTMLRenderer, cache: PatchCache,
  splice: BlockSplice, firstChild: number, count: number,
): PatchBlocksStats | null {
  if (!isPlainDocument(root.green) || splice.newTo - splice.from > 8192) return null
  let { from, oldTo, newTo } = splice
  const children = root.sliceChildren(firstChild + from, firstChild + newTo)
  const start = from
  // The parser can include unchanged seams in its window. Keep their live nodes.
  while (from < oldTo && from < newTo && cache.lastRuns[from].node === children[from - start]) from++
  while (oldTo > from && newTo > from && cache.lastRuns[oldTo - 1].node === children[newTo - start - 1]) {
    oldTo--
    newTo--
  }

  const removed = cache.lastRuns.slice(from, oldTo)
  const removedKeys = new Set(removed.map(run => run.key))
  const replacement: PatchRun[] = []
  let html = ''
  for (let i = from; i < newTo; i++) {
    const node = children[i - start]
    const key = blockKey(node, i)
    if (cache.lastNode.has(key) && !removedKeys.has(key)) return null
    const markup = renderer.render(node)
    if (classifyHtml(markup) !== 'element') return null
    replacement.push({ key, node, html: markup, kind: 'element', blockFrom: i, blockTo: i + 1, blockKeys: [key] })
    html += markup
  }
  const template = container.ownerDocument.createElement('template')
  template.innerHTML = html
  if (!domMirrorsRuns(template.content, replacement)) return null

  const after = container.childNodes[oldTo] ?? null
  let cursor: ChildNode | null = container.childNodes[from] ?? null
  while (cursor !== after && cursor !== null) {
    const next: ChildNode | null = cursor.nextSibling
    container.removeChild(cursor)
    cursor = next
  }
  container.insertBefore(template.content, after)
  if (container.childNodes.length !== count) throw new ReshapedRunError()

  for (const { key } of removed) {
    cache.lastNode.delete(key)
    cache.lastHtml.delete(key)
    cache.lastClass.delete(key)
    cache.lastKeySet.delete(key)
  }
  cache.lastRuns.splice(from, oldTo - from, ...replacement)
  cache.lastKeys.splice(from, oldTo - from, ...replacement.map(run => run.key))
  for (const run of replacement) {
    cache.lastNode.set(run.key, run.node)
    cache.lastHtml.set(run.key, run.html)
    cache.lastClass.set(run.key, 'element')
    cache.lastKeySet.add(run.key)
  }
  for (let i = newTo; i < count; i++) {
    const run = cache.lastRuns[i]
    run.blockFrom = i
    run.blockTo = i + 1
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = getBlockWindow(root)
  return { mode: 'blocks', total: count, patched: replacement.length + removed.length, windowed: true }
}

/** Apply an exact parser splice in an independently rendered document. */
function patchPlainBlocks(
  container: HTMLElement,
  root: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
  splice: BlockSplice,
): PatchBlocksStats | null {
  const window = getBlockWindow(root)
  const count = window ? window.to - window.from : root.childCount
  if (cache.plainRenderer !== renderer || cache.idMode !== HTMLRenderer.idMode ||
    !renderer.supportsPlainBlockSplices() || count !== cache.lastRuns.length + splice.newTo - splice.oldTo ||
    (window !== undefined && !isPlainDocument(root.green))) return null
  if (splice.oldTo !== splice.newTo) return splicePlainRuns(container, root, renderer, cache, splice, window?.from ?? 0, count)
  if (splice.newTo - splice.from > 16) return null

  const updates: Array<{ before: PatchRun; after: PatchRun; element: Node }> = []
  for (let i = splice.from; i < splice.newTo; i++) {
    const node = root.childAt(i + (window?.from ?? 0))!
    const before = cache.lastRuns[i]
    const element = container.childNodes[i]
    if (!element || element.nodeType !== 1 || before.kind !== 'element' ||
      before.blockFrom !== i || before.blockTo !== i + 1 ||
      before.node.kind !== node.kind || !isPlainBlock(node.green)) return null
    if (before.node === node) continue
    const key = blockKey(node, i)
    const html = renderer.render(node)
    if (classifyHtml(html) !== 'element') return null
    updates.push({ before, after: { ...before, node, key, html, blockKeys: [key] }, element })
  }

  let patched = 0
  for (const { before, after, element } of updates) {
    if (before.html !== after.html) {
      updateRunContent(container, element, after, renderer, before)
      patched++
    }
    updateSparseRun(cache, before, after)
  }
  cache.renderedRoot = root.green
  cache.renderedWindow = window
  return { mode: 'blocks', total: count, patched, windowed: true }
}

/** Full rebuild of the container from the whole tree. */
function fullRebuild(
  container: HTMLElement,
  rootNode: RedNode,
  renderer: HTMLRenderer,
  cache: PatchCache,
): PatchBlocksStats {
  container.innerHTML = renderer.render(rootNode)
  const blocks = rootNode.children
  const keys: string[] = []
  cache.lastHtml.clear()
  cache.lastNode.clear()
  cache.lastClass.clear()
  cache.lastKeySet = new Set()
  for (let i = 0; i < blocks.length; i++) {
    const node = blocks[i]
    const key = blockKey(node, i)
    keys.push(key)
    cache.lastKeySet.add(key)
    const html = renderer.render(node)
    cache.lastHtml.set(key, html)
    cache.lastNode.set(key, node)
    cache.lastClass.set(key, classifyHtml(html))
  }
  cache.lastKeys = keys
  cache.lastRuns = buildRuns(blocks, keys, (node, key) => ({
    html: cache.lastHtml.get(key)!,
    kind: cache.lastClass.get(key)!,
  }))
  // A run list the DOM does not mirror is no base to patch from: forget it, so
  // the desync guard sends the next patch here again.
  if (!domMirrorsRuns(container, cache.lastRuns)) cache.lastRuns = []
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'full', total: blocks.length, patched: blocks.length }
}

/**
 * Whether the whole-document parse put every run in its own node.
 *
 * The HTML parser reshapes malformed markup across block boundaries, and a
 * node count can survive that by coincidence: a `[box]` whose unbalanced body
 * pushes trailing text out of its `<details>` still yields one element, and
 * that text merges into the bare-text run after it — same count, but the text
 * node now holds text the run does not. The cached run would then be skipped
 * as unchanged forever. So each slot is checked for its kind and tag, and each
 * text run for its exact text. O(runs), and text runs are a few characters.
 */
function domMirrorsRuns(container: ParentNode, runs: readonly PatchRun[]): boolean {
  const nodes = container.childNodes
  if (nodes.length !== runs.length) return false
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    const node = nodes[i]
    if (run.kind === 'element') {
      if (node.nodeType !== 1) return false
      const tag = renderedTag(run.html)
      if (tag !== null && (node as Element).tagName.toUpperCase() !== tag) return false
    } else if (node.nodeType !== 3 || (node as Text).data !== textOfRun(run.html)) {
      return false
    }
  }
  return true
}

/**
 * The text a bare-text run's HTML parses to: `escapeHtml`'s entities decoded
 * and line endings normalized as the HTML parser does. Null when the run holds
 * markup, which a single text node cannot mirror.
 */
function textOfRun(html: string): string | null {
  if (html.includes('<')) return null
  let text = html
  if (text.includes('&')) {
    text = text.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) =>
      e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'")
  }
  if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n')
  return text
}

/**
 * Reconcile `container`'s children against `rootNode`'s top-level blocks by
 * stable key, over the RUN lists (which mirror the DOM 1:1 — see module docs).
 *
 * Surviving runs keep the SAME DOM node (moved in place when their position
 * shifted, so identity and runtime state survive); new runs are inserted;
 * orphans are removed at the tail. Content changes morph element runs in place
 * and swap the text node of text runs.
 *
 * Returns what was done so callers/tests can assert the fast path fired.
 */
function reconcileKeyed(
  container: HTMLElement,
  rootNode: RedNode,
  keys: string[],
  renderer: HTMLRenderer,
  cache: PatchCache,
  options: PatchBlocksOptions,
): PatchBlocksStats {
  const oldRuns = cache.lastRuns
  const oldRunByKey = new Map(oldRuns.map((r) => [r.key, r]))

  // Old DOM ↔ run-key map (1:1 by construction — runs mirror childNodes).
  const oldByKey = new Map<string, Node>()
  for (let i = 0; i < oldRuns.length; i++) {
    const child = container.childNodes[i]
    if (child) oldByKey.set(oldRuns[i].key, child)
  }

  // ── Pass 1 (no DOM writes): compute the new runs. Reference-equal blocks
  // reuse their cached html/classification (no render); changed blocks render.
  // ── Pass 2: reconcile the DOM against the new run order.
  // Ambos passes comparten el fallback: si el render de un bloque o el morph
  // lanzan, se notifica vía onError y se reconstruye completo (el contrato
  // histórico de patchBlocksInto es nunca lanzar hacia el llamante).
  const blocks = rootNode.children
  let runs: PatchRun[]
  let patched = 0
  try {
    runs = buildRuns(blocks, keys, (node, key) => {
      if (cache.lastNode.get(key) === node && !isContextSensitive(node)) {
        return { html: cache.lastHtml.get(key) ?? '', kind: cache.lastClass.get(key) ?? 'none' }
      }
      const html = renderer.render(node)
      const kind = classifyHtml(html)
      cache.lastHtml.set(key, html)
      cache.lastNode.set(key, node)
      cache.lastClass.set(key, kind)
      return { html, kind }
    })

    // ── Pre-pass: drop DOM nodes whose run no longer exists. ──────────────
    // A run whose key vanished (its block was replaced by a new id — e.g.
    // typing at the START of the document re-keys the first block) must leave
    // the DOM BEFORE the reconcile loop. The old algorithm only removed it at
    // the tail: every surviving run then saw `element !== anchor` (the corpse
    // sat at the front) and got moved one slot — 79997 `insertBefore` calls on
    // an 80k-child container ≈ 14s. Removing orphans first means a pure shift
    // (insert/delete anywhere) moves ZERO nodes.
    const newKeySet = new Set<string>()
    for (let i = 0; i < runs.length; i++) newKeySet.add(runs[i].key)
    // An orphan that held a brand-new run's slot is morphed, not replaced:
    // registered under the new key, the walk below finds it like a survivor.
    const adopted = adoptOrphanRuns(
      oldRuns,
      (index) => container.childNodes[index],
      runs,
      (run) => newKeySet.has(run.key),
      (run) => oldRunByKey.has(run.key),
    )
    for (const [oldIndex, run] of adopted) {
      const node = container.childNodes[oldIndex]
      if (!node) continue
      oldByKey.set(run.key, node)
      oldRunByKey.set(run.key, oldRuns[oldIndex])
    }
    // Walk the OLD runs; any whose key is gone is an orphan. `childNodes` is a
    // live list, so collect the nodes first, then remove them (the survivors
    // keep their identity — this is what preserves open `<details>`).
    const orphanNodes: Node[] = []
    for (let i = 0; i < oldRuns.length; i++) {
      if (!newKeySet.has(oldRuns[i].key) && !adopted.has(i)) {
        const node = container.childNodes[i]
        if (node) orphanNodes.push(node)
      }
    }
    for (let i = 0; i < orphanNodes.length; i++) {
      container.removeChild(orphanNodes[i])
    }

    // ── Pass 2: reconcile the DOM against the new run order. ──────────────
    // `anchor` is the next DOM node the new order expects; walking it with
    // `nextSibling` (not `childNodes[domIndex]`) means a node already in place
    // is never touched, and a freshly inserted node does not shift the anchor
    // of every run after it.
    let anchor: Node | null = container.firstChild
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]
      const prev = oldRunByKey.get(run.key)
      const element = oldByKey.get(run.key)

      if (!element) {
        // Brand-new run (block insertion, id churn, text-run split).
        container.insertBefore(nodeFromHtml(run.html), anchor)
        patched++
        continue
      }

      if (element !== anchor) {
        // Surviving run that moved (a genuine reorder): move the SAME node —
        // its runtime state survives. A pure shift never lands here: the
        // orphan pre-pass already removed the node that used to sit in front.
        container.insertBefore(element, anchor)
      } else {
        anchor = anchor!.nextSibling
      }

      // Unchanged content (same composition, same rendered output).
      if (prev && prev.blockKeys.length === run.blockKeys.length && prev.html === run.html) {
        continue
      }

      updateRunContent(container, element, run, renderer, prev)
      patched++
    }
  } catch (err) {
    if (!(err instanceof ReshapedRunError)) options.onError?.(err)
    return fullRebuild(container, rootNode, renderer, cache)
  }

  // Safety net: with orphans removed up front and every surviving node walked
  // exactly once by the loop, nothing should remain — but if a run rendered to
  // a different node count than last time (parser merge edge), drop the tail.
  while (container.childNodes.length > runs.length) {
    container.removeChild(container.childNodes[runs.length])
  }

  // Prune the cache: removed blocks leave dead entries, and node ids are never
  // reused, so without pruning the maps would grow unbounded between rebuilds.
  if (cache.lastNode.size !== keys.length) {
    const live = new Set(keys)
    for (const k of Array.from(cache.lastNode.keys())) {
      if (!live.has(k)) {
        cache.lastNode.delete(k)
        cache.lastHtml.delete(k)
        cache.lastClass.delete(k)
      }
    }
  }
  // The cumulative key set stays hot while the document churns ids (typing at
  // the start minted a fresh id per keystroke); rebuild it once it dwarfs the
  // live document so the `added` guard stays cheap forever.
  if (cache.lastKeySet.size > keys.length * 2) {
    cache.lastKeySet = new Set(keys)
  }

  cache.lastKeys = keys
  cache.lastRuns = runs
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'blocks', total: keys.length, patched }
}

/**
 * Below this many top-level blocks, skip the windowed path entirely.
 *
 * The windowed bookkeeping (churn scan, key/reference unions, scoped maps,
 * anchor walk) costs a fixed ~2-3 ms; the full keyed walk costs O(blocks).
 * Measured crossover on this module's shape (100 to 4000 blocks, typing and
 * mid-document edits on the real 500 KB fixture): the windowed path wins at
 * EVERY size — 2× on the 457-block fixture and still ahead at 4000. The
 * earlier "crossover well above 2k" claim predates the lazy-offset work,
 * which removed the per-block range reads the windowed path used to pay
 * (the walk now locates the window by churn and reads nothing). The
 * threshold sits at 200 to skip the bookkeeping only for tiny documents
 * where a single innerHTML parse beats either reconcile.
 */
const MIN_WINDOWED_BLOCKS = 200

/**
 * Windowed reconciliation — the 500k-character path.
 *
 * The full `reconcileKeyed` walks every run of the document, which at 100k+
 * top-level blocks costs tens of milliseconds per keystroke even when only a
 * handful of blocks changed. With a `change` range (the model knows exactly
 * what it edited) plus the parser's red-subtree reuse (blocks the edit did not
 * touch are the SAME RedNode objects), this path locates the edited region by
 * source offset and reconciles ONLY the runs overlapping it:
 *
 *   - the NEW runs overlapping [start, end)  (new coordinates), and
 *   - the OLD runs overlapping [start, endOld) (OLD coordinates — `endOld` is
 *     what keeps this correct when the edit inserted or deleted blocks, where
 *     index-based mapping would land on the wrong old runs).
 *
 * Everything outside the window is guaranteed unchanged by the incremental
 * parser contract (green-sharing → red reuse → reference identity), so its DOM
 * nodes are left completely untouched — a pure shift now costs O(window)
 * instead of O(document). The window is still reconciled by stable key with
 * the same morph/insert/remove semantics as the full path, so runtime state
 * (an open `<details>`) inside the edited region survives.
 *
 * Returns the stats, or `null` when the caller should fall back to the full
 * reconcile: no reliable window (whole-document edit), the tree churned
 * outside the window (a rebuild where the parser contract does not hold), or
 * the document is small enough that the full walk is already cheaper than the
 * windowed bookkeeping (see `MIN_WINDOWED_BLOCKS`).
 */
function reconcileWindowed(
  container: HTMLElement,
  rootNode: RedNode,
  change: TextChangeRange,
  renderer: HTMLRenderer,
  cache: PatchCache,
  options: PatchBlocksOptions,
): PatchBlocksStats | null {
  const blocks = rootNode.children
  const n = blocks.length
  if (n === 0) return null
  const minBlocks = options.minWindowedBlocks ?? MIN_WINDOWED_BLOCKS
  if (n < minBlocks) return null
  const __bail = (): null => null

  // ── Block window (new coordinates), derived from the CHURN. ────────────
  // The incremental parser re-keys every block inside its reparse window
  // (roughly [first-1, last+2], plus a leftward walk over newline runs) and
  // leaves everything else reference-identical. So the blocks the edit really
  // touched are exactly the ones that are NOT reference-identical to the
  // cache. Walk outward from the churn until the blocks are identical again:
  // the resulting window is exact by construction — no margin guessing, and
  // it stays small because a normal edit churns only the parser's window.
  //
  // The window is seeded by CHURN, not by source span: locating it through
  // ranges reads `blocks[i].range` for every block up to the edit, and each
  // read materializes the pending lazy shift of every displaced-but-unchanged
  // block (see `RedNode.setStart`) — the subtree walk the lazy shift was
  // meant to eliminate, moved from buildRed to here. By the partition
  // invariant the edit always lands inside some churned block, so the churn
  // scan finds the same window and reads nothing. Keyed with `blockKey` (the
  // same criterion the cache uses) — a bare `.id` would silently treat every
  // block as churned if an id were ever falsy, bailing to the full path on
  // every keystroke.
  const churned = (b: RedNode, i: number): boolean =>
    cache.lastNode.get(blockKey(b, i)) !== b
  let firstChanged = n
  for (let i = 0; i < n; i++) {
    if (churned(blocks[i], i)) {
      firstChanged = i
      break
    }
  }
  let lastChanged = -1
  for (let i = n - 1; i >= 0; i--) {
    if (churned(blocks[i], i)) {
      lastChanged = i
      break
    }
  }
  // Defensive pin when nothing churned (an edit with no observable effect, or
  // a first patch where the cache was still empty): `winEnd` would index
  // `blocks[n]` (OOB crash — this code sits outside the try/catch, so it would
  // escape to the caller). Pin the window to the tail blocks; the churn-walk
  // below widens it over the real edited region.
  if (firstChanged === n) {
    firstChanged = Math.max(0, n - 1)
    lastChanged = Math.max(lastChanged, firstChanged)
  }
  if (lastChanged < firstChanged) lastChanged = firstChanged
  let winStart = firstChanged
  let winEnd = lastChanged + 1
  while (winStart > 0 && churned(blocks[winStart - 1], winStart - 1)) winStart--
  while (winEnd < n && churned(blocks[winEnd], winEnd)) winEnd++

  // A window covering most of the document (paste / load / whole-doc edit — a
  // whole-tree rebuild churns everything) is better served by the single-pass
  // full reconcile.
  if (winEnd - winStart > n / 2) return __bail()

  const keys = blocks.map((b, i) => blockKey(b, i))

  // ── Build the new runs. Reference-identical blocks reuse cached html, so
  // this is O(n) cheap map lookups; only window blocks render.
  let runs: PatchRun[]
  try {
    runs = buildRuns(blocks, keys, (node, key) => {
      if (cache.lastNode.get(key) === node && !isContextSensitive(node)) {
        return { html: cache.lastHtml.get(key) ?? '', kind: cache.lastClass.get(key) ?? 'none' }
      }
      const html = renderer.render(node)
      const kind = classifyHtml(html)
      cache.lastHtml.set(key, html)
      cache.lastNode.set(key, node)
      cache.lastClass.set(key, kind)
      return { html, kind }
    })
  } catch (err) {
    options.onError?.(err)
    return null
  }

  const oldRuns = cache.lastRuns

  const DBG = BP_DEBUG()
  const dbg = (...a: unknown[]): void => {
    if (DBG) console.log('[BP]', ...a)
  }
  // OJO: `dbg(...)` evalúa sus argumentos ANTES de entrar, así que las
  // llamadas que construyen algo —`.map()`, plantillas, `slice`— van dentro
  // de un `if (DBG)`. Este es el camino de cada pulsación: los cuatro
  // volcados de abajo recorrían la ventana entera y construían una cadena por
  // ejecución, con la depuración apagada, para tirarlo todo.


  // ── Old window (OLD coordinates). ──────────────────────────────────────
  // Walk the old runs (lockstep with the DOM — a 1:1 mirror) until we pass
  // the edited region. Using `endOld` (old coordinates) keeps the boundary
  // correct under insertions/deletions: a deleted region spans old runs the
  // new tree no longer has, and only the old span can see them.
  const previous = cache.renderedRoot
  if (previous === null) return null
  const mountedFrom = cache.renderedWindow?.from ?? 0
  const oldToAtEdit = firstRun(oldRuns, run =>
    cache.sourceStart + previous.childStartOffset(mountedFrom + run.blockFrom) >= change.endOld)
  const oldFromAtEdit = firstRun(oldRuns, run =>
    cache.sourceStart + previous.childStartOffset(mountedFrom + run.blockTo) >= change.start)
  let oldFrom = oldFromAtEdit <= oldToAtEdit && oldFromAtEdit < oldRuns.length ? oldFromAtEdit : 0
  let oldTo = oldToAtEdit
  // Margins: the previous run (run-boundary merges) and the parser's widened
  // tail (last+2 blocks — re-parsed, so their old nodes are orphans).
  if (oldFrom > 0) oldFrom -= 1
  oldTo = Math.min(oldRuns.length, oldTo + 2)

  // ── New window in run space: the runs overlapping the churn block window. ──
  // Runs are the DOM unit and can straddle block boundaries (text runs), so
  // slice by BLOCK INDEX — `winStart`/`winEnd` are block positions and every
  // run's `blockFrom`/`blockTo` are block positions too, so the overlap test
  // needs no range reads (a span comparison would materialize the displaced
  // blocks' lazy shifts again). One run of margin on each side covers
  // boundary merges/splits.
  let newFrom = runs.length
  let newTo = runs.length
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    if (newFrom === runs.length && run.blockTo > winStart) newFrom = i
    if (run.blockFrom >= winEnd) {
      newTo = i
      break
    }
  }
  if (newFrom === runs.length) newFrom = Math.max(0, runs.length - 1)
  if (newFrom > 0) newFrom -= 1
  newTo = Math.min(runs.length, newTo + 2)

  // ── Align: both windows must cover the SAME run region. ────────────────
  // Runs outside the region are identical in both trees (same keys, same
  // order), so the two span computations must agree — the parser's reparse
  // window can re-key runs just past the edit on either side, and the old
  // side can span a deleted region the new tree no longer has. If one window
  // covered a run the other did not, the run would be matched on one side and
  // treated as brand-new on the other — duplicating its node. Union both
  // ranges; the extra coverage is harmless (unchanged runs match by key and
  // cost no DOM writes).
  const from = Math.min(newFrom, oldFrom)
  const to = Math.max(newTo, oldTo)

  // ── Scoped keyed reconcile over the window ─────────────────────────────
  const oldToClamped = Math.min(oldRuns.length, to)

  // Key-set union, not just index union: a prepend/append re-keys the churned
  // blocks (they get brand-new ids at the same window positions) while
  // reference-identical runs just outside the reparse window (the quote below)
  // KEEP their keys — and land at a different index in the two run lists. The
  // index union then slices one list without the other's surviving run, and
  // the orphan pre-pass would remove it from the DOM even though it still
  // exists in the new tree. Expand the NEW window to cover every old-window
  // key that survived (identical ⇒ the walk costs nothing), both ends, and
  // anchor the DOM at the earliest start of either window.
  const oldWinRuns = oldRuns.slice(from, oldToClamped)
  const oldWinKeySet = new Set<string>()
  for (let i = 0; i < oldWinRuns.length; i++) oldWinKeySet.add(oldWinRuns[i].key)
  let toNew = Math.min(runs.length, to)
  while (toNew < runs.length && oldWinKeySet.has(runs[toNew].key)) toNew++
  let fromNew = from
  while (fromNew > 0 && oldWinKeySet.has(runs[fromNew - 1].key)) fromNew--
  const newWinRuns = runs.slice(fromNew, toNew)
  // Old runs may begin before the index window too (backward expansion): the
  // DOM anchor and old node list must start at the same earliest index.
  const oldWinFrom = Math.min(from, fromNew)

  // Reference-identity union: a block DELETED before a surviving run re-keys
  // every block after it (the quote went n732 → n762 above), so the key-set
  // union cannot see that the old n732 run and the new n762 run are the SAME
  // RedNode object. The red-reuse contract guarantees it, so widen the OLD
  // window to include runs whose NODE lives on in the new window — the walk
  // then MOVES the old node in place instead of inserting a duplicate.
  //
  // The twin is NOT always near the window edge. The reparse window can be
  // large (a 20 KB mid-document delete re-keys a whole run of siblings), and
  // every surviving run after the edit is then displaced by the number of
  // deleted runs — measured: delete-20k left 24 twins in oldRuns[251..274]
  // while the fixed band stopped at oldToClamped + 8 = 251. A bounded band
  // misses them, the walk inserts duplicates, and the DOM ends up with
  // orphaned blocks (452 childNodes vs 428 on the real 500 KB fixture).
  //
  // Fix: extend the band over the old runs whose NODE is present in the new
  // window — those are exactly the re-keyed survivors the walk must move, not
  // orphan (a run whose node is NOT in the new window stops the scan: it is
  // a genuine structural change, where removing + inserting is right). Both
  // sides, so a large insert re-keys survivors backward too.
  const newByNode = new Map<RedNode, PatchRun>()
  for (let i = 0; i < newWinRuns.length; i++) {
    if (!newByNode.has(newWinRuns[i].node)) newByNode.set(newWinRuns[i].node, newWinRuns[i])
  }
  let oldWinTo = oldToClamped
  let oldWinFrom2 = oldWinFrom
  let bandTo = Math.min(oldRuns.length, oldToClamped + 8)
  // Extend the tail of the identity band while the old runs are twins of the
  // new window. `oldToClamped` is where the old window ended by KEY; survivors
  // re-keyed by a big edit live right after it, each one reference-identical
  // to a new-window run, so scanning until the first non-twin covers exactly
  // the displaced tail with no arbitrary margin to guess. Cost is bounded by
  // the displaced tail itself — normal keystrokes stop after ~0 runs because
  // runs beyond the window keep their keys and are matched by key, not node.
  while (bandTo < oldRuns.length && newByNode.has(oldRuns[bandTo].node)) bandTo++
  // Same for the head: a large insertion re-keys the runs BEFORE the edit
  // (their keys shift backward), so walk left while old runs are twins too.
  let bandFromFinal = Math.max(0, oldWinFrom - 3)
  while (bandFromFinal > 0 && newByNode.has(oldRuns[bandFromFinal - 1].node)) bandFromFinal--
  const oldNodeToIdx = new Map<RedNode, number>()
  for (let i = bandFromFinal; i < bandTo; i++) {
    if (!oldNodeToIdx.has(oldRuns[i].node)) oldNodeToIdx.set(oldRuns[i].node, i)
  }
  for (let i = 0; i < newWinRuns.length; i++) {
    const run = newWinRuns[i]
    if (oldWinKeySet.has(run.key)) continue
    const oldIdx = oldNodeToIdx.get(run.node)
    if (oldIdx === undefined) continue
    if (oldIdx < oldWinFrom2) oldWinFrom2 = oldIdx
    if (oldIdx + 1 > oldWinTo) oldWinTo = oldIdx + 1
  }
  const oldWinRunsFinal = oldRuns.slice(oldWinFrom2, oldWinTo)
  const newWinRunsFinal = newWinRuns

  if (DBG) {
    dbg('change', { start: change.start, end: change.end, endOld: change.endOld })
    dbg('oldWin', oldWinFrom2, oldWinTo, 'keys', oldWinRunsFinal.map((r) => `${r.key}:${r.node.kind}`).slice(0, 40))
    dbg('newWin', fromNew, toNew, 'keys', newWinRunsFinal.map((r) => `${r.key}:${r.node.kind}`).slice(0, 40))
    dbg('newWinKeySet', [...newWinRunsFinal.map((r) => r.key).slice(0, 40)])
  }

  // DOM anchor at the window start, and the window's old nodes.
  // Indexed, not walked. `childNodes` is a live NodeList with indexed access,
  // so asking for the window's first node is one lookup; stepping to it one
  // `nextSibling` at a time was O(blocks before the edit) and, on a document
  // of 30.000 top-level blocks, the single largest term left in this
  // function's bookkeeping — 11 ms per keystroke, more than the reconcile it
  // was preparing for. The two are exactly equivalent: the k-th child is the
  // k-th child.
  const anchorNode: Node | null = container.childNodes[oldWinFrom2] ?? null
  const oldWinNodes: Node[] = []
  let node: Node | null = anchorNode
  for (let i = oldWinFrom2; i < oldWinTo; i++) {
    if (node) oldWinNodes.push(node)
    node = node?.nextSibling ?? null
  }
  const afterWindow = node

  const oldRunByKey = new Map<string, PatchRun>()
  const oldRunByNode = new Map<RedNode, PatchRun>()
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const old = oldWinRunsFinal[i]
    oldRunByKey.set(old.key, old)
    // Re-keyed survivors: the walk may find the new run by NODE identity
    // instead of key (a deleted/inserted block shifted every id after it).
    if (!oldRunByNode.has(old.node)) oldRunByNode.set(old.node, old)
  }

  const oldByKey = new Map<string, Node>()
  const oldByNode = new Map<RedNode, Node>()
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const el = oldWinNodes[i]
    if (!el) continue
    oldByKey.set(oldWinRunsFinal[i].key, el)
    if (!oldByNode.has(oldWinRunsFinal[i].node)) oldByNode.set(oldWinRunsFinal[i].node, el)
  }

  let patched = 0
  try {
    // Orphan pre-pass (scoped): drop old-window nodes whose run key no longer
    // exists BEFORE the anchor walk, so a pure shift moves zero nodes. A node
    // whose RedNode lives on (re-keyed) is NOT an orphan — it is moved by the
    // walk. The removed set doubles as the survival test for the anchor below
    // — a node can be "in" the container yet report `isConnected === false`
    // when the container itself is detached (tests, hidden panels), so
    // connection state is tracked explicitly, never via `Node.isConnected`.
    const newKeySet = new Set<string>()
    for (let i = 0; i < newWinRunsFinal.length; i++) newKeySet.add(newWinRunsFinal[i].key)
    // The block under the edit comes back re-keyed; adopt its old element so
    // the walk morphs it (see `adoptOrphanRuns`).
    const adopted = adoptOrphanRuns(
      oldWinRunsFinal,
      (index) => oldWinNodes[index],
      newWinRunsFinal,
      (run) => newKeySet.has(run.key) || newByNode.has(run.node),
      (run) => oldRunByKey.has(run.key) || oldRunByNode.has(run.node),
    )
    for (const [oldIndex, run] of adopted) {
      const el = oldWinNodes[oldIndex]
      if (!el) continue
      oldByKey.set(run.key, el)
      oldRunByKey.set(run.key, oldWinRunsFinal[oldIndex])
    }
    const removed = new Set<Node>()
    for (let i = 0; i < oldWinRunsFinal.length; i++) {
      const k = oldWinRunsFinal[i].key
      if (newKeySet.has(k) || newByNode.has(oldWinRunsFinal[i].node) || adopted.has(i)) continue
      const el = oldWinNodes[i]
      if (DBG) dbg('orphan?', k, oldWinRunsFinal[i].node.kind, 'el=', el ? (el.nodeType === 1 ? (el as Element).tagName : `text:'${String((el as Text).data ?? '').slice(0, 20)}'`) : 'null')
      if (el && !removed.has(el)) {
        removed.add(el)
        container.removeChild(el)
        dbg('  REMOVED', k)
      }
    }

    // Anchor: the first surviving node of the old window (insertions go
    // before it), or the suffix when every old-window node was orphaned.
    let walkAnchor: Node | null = null
    for (let i = 0; i < oldWinRunsFinal.length; i++) {
      const el = oldWinNodes[i]
      if (el && !removed.has(el)) {
        walkAnchor = el
        break
      }
    }
    if (walkAnchor === null) walkAnchor = afterWindow

    // Anchor walk over the new window runs — same semantics as the full path.
    let cursor = walkAnchor
    for (let i = 0; i < newWinRunsFinal.length; i++) {
      const run = newWinRunsFinal[i]
      // By key first (same id), then by node identity (re-keyed survivor).
      const prev = oldRunByKey.get(run.key) ?? oldRunByNode.get(run.node)
      const element = oldByKey.get(run.key) ?? oldByNode.get(run.node)

      if (DBG) dbg('WALK', run.key, run.node.kind, 'element=', element ? (element.nodeType === 1 ? (element as Element).tagName : 'text') : 'NEW', 'cursor=', cursor ? (cursor.nodeType === 1 ? (cursor as Element).tagName : 'text') : 'null')

      if (!element) {
        container.insertBefore(nodeFromHtml(run.html), cursor)
        patched++
        continue
      }

      if (element !== cursor) {
        container.insertBefore(element, cursor)
      } else {
        cursor = cursor?.nextSibling ?? null
      }

      if (prev && prev.blockKeys.length === run.blockKeys.length && prev.html === run.html) {
        continue
      }

      updateRunContent(container, element, run, renderer, prev)
      patched++
    }

    // Safety net (parser-merge edges): the window region must end exactly at
    // the first suffix node. Leftovers of runs that rendered to a different
    // node count sit between the walk's end and the suffix — drop them.
    let tail = cursor
    if (DBG) dbg('tail-safety: cursor=', cursor ? (cursor.nodeType === 1 ? (cursor as Element).tagName : `text:'${String((cursor as Text).data ?? '').slice(0, 15)}'`) : 'null', 'afterWindow=', afterWindow ? (afterWindow.nodeType === 1 ? (afterWindow as Element).tagName : `text:'${String((afterWindow as Text).data ?? '').slice(0, 15)}'`) : 'null')
    let tailCount = 0
    while (tail !== afterWindow) {
      if (!tail) break
      const next = tail.nextSibling
      container.removeChild(tail)
      tailCount++
      tail = next
    }
    dbg('tail-safety: removed', tailCount)
    if (container.childNodes.length !== runs.length) return fullRebuild(container, rootNode, renderer, cache)
  } catch (err) {
    // The walk may have written part of the window already, so the DOM no
    // longer mirrors `lastRuns`: the keyed fallback cannot run on it.
    if (err instanceof ReshapedRunError) return fullRebuild(container, rootNode, renderer, cache)
    options.onError?.(err)
    return null
  }

  // ── Cache ──────────────────────────────────────────────────────────────
  // Only window keys can have died (everything outside is reference-identical
  // and already cached), so prune just those.
  const newWinKeySet = new Set(newWinRunsFinal.map((r) => r.key))
  for (let i = 0; i < oldWinRunsFinal.length; i++) {
    const k = oldWinRunsFinal[i].key
    if (!newWinKeySet.has(k)) {
      cache.lastNode.delete(k)
      cache.lastHtml.delete(k)
      cache.lastClass.delete(k)
    }
  }
  // Keep the cumulative key set hot for the full path's `added` guard, and
  // rebuild it once it dwarfs the live document (same policy as the full path).
  for (let i = 0; i < newWinRunsFinal.length; i++) cache.lastKeySet.add(newWinRunsFinal[i].key)
  if (cache.lastKeySet.size > keys.length * 2) {
    cache.lastKeySet = new Set(keys)
  }

  cache.lastKeys = keys
  cache.lastRuns = runs
  recordSnapshot(cache, rootNode, renderer)
  return { mode: 'blocks', total: keys.length, patched, windowed: true }
}

/**
 * Reconcile `container`'s children against `rootNode`'s top-level blocks.
 *
 * Inline edits morph only the changed block; structural edits (insert, remove,
 * reorder) are reconciled by key so untouched blocks keep their DOM identity.
 * Returns what was done so callers/tests can assert the fast path fired.
 */
export function patchBlocksInto(
  container: HTMLElement,
  rootNode: RedNode | null,
  options: PatchBlocksOptions = {},
): PatchBlocksStats {
  const renderer = options.renderer ?? defaultRenderer
  const cache = getCache(container)

  if (!rootNode) {
    container.innerHTML = ''
    cache.lastHtml.clear()
    cache.lastNode.clear()
    cache.lastClass.clear()
    cache.lastKeys = []
    cache.lastKeySet = new Set()
    cache.lastRuns = []
    cache.renderedRoot = null
    cache.renderedWindow = undefined
    cache.renderer = null
    cache.plainRenderer = null
    return { mode: 'full', total: 0, patched: 0 }
  }

  if (options.forceRebuild) {
    bpTrace({ why: 'forceRebuild' })
    return fullRebuild(container, rootNode, renderer, cache)
  }

  // DOM out of sync with the cache (a host replaced the innerHTML behind our
  // back, or a run rendered to a different node count than last time).
  if (container.childNodes.length !== cache.lastRuns.length) {
    bpTrace({ why: 'desync', kids: container.childNodes.length, runs: cache.lastRuns.length })
    return fullRebuild(container, rootNode, renderer, cache)
  }

  // The edited region, when the model told us (explicitly, or attached to the
  // root by `DocumentModel`). Windowed reconcile first — it falls back below
  // when the edit is too big or the tree churned outside the window.
  const change =
    options.change !== undefined
      ? options.change ?? undefined
      : (rootNode as RedNode & { __changeRange?: TextChangeRange | null }).__changeRange ?? undefined
  if (change) {
    const mounted = getBlockWindow(rootNode)
    const splice = getMountedBlockSplice(rootNode, cache.renderedRoot, cache.renderedWindow)
    if (splice) {
      try {
        const lines = patchEditedLines(container, rootNode, renderer, cache, splice)
        if (lines !== null) {
          bpTrace({ why: 'line-splice' })
          return lines
        }
        if (mounted || rootNode.childCount >= (options.minWindowedBlocks ?? MIN_WINDOWED_BLOCKS)) {
          const local = patchPlainBlocks(container, rootNode, renderer, cache, splice)
          if (local !== null) {
            bpTrace({ why: 'block-splice' })
            return local
          }
        }
      } catch (err) {
        if (!(err instanceof ReshapedRunError)) options.onError?.(err)
        return fullRebuild(container, rootNode, renderer, cache)
      }
    }
    const sameWindow = mounted?.from === cache.renderedWindow?.from && mounted?.to === cache.renderedWindow?.to
    const windowed = sameWindow ? reconcileWindowed(container, rootNode, change, renderer, cache, options) : null
    if (windowed) {
      bpTrace({ why: windowed.windowed ? 'windowed' : 'reshaped' })
      return windowed
    }
    bpTrace({ why: 'windowed-declinado' })
  } else {
    bpTrace({ why: 'sin-changeRange' })
  }

  const blocks = rootNode.children
  const keys = blocks.map((n, i) => blockKey(n, i))

  // Edit script bigger than the previous document (a whole new document in the
  // same container, ids regenerated en masse): one full innerHTML parse beats
  // inserting every block individually. Uses the cumulative key set instead of
  // building a fresh Set from `lastKeys` on every keystroke (see PatchCache).
  const oldSet = cache.lastKeySet
  let added = 0
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    if (!oldSet.has(k)) added++
    oldSet.add(k)
  }
  if (added >= cache.lastKeys.length) {
    bpTrace({ why: 'added>=lastKeys', added, lastKeys: cache.lastKeys.length })
    return fullRebuild(container, rootNode, renderer, cache)
  }

  bpTrace({ why: 'keyed' })
  return reconcileKeyed(container, rootNode, keys, renderer, cache, options)
}
