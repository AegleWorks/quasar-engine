import { TEXT_LEAF_ATTR } from './domMarkers'

// Cache the leaves actually requested by selection/caret painting. There's
// no scan of the document or observer on the editor's entire DOM.
const mountedLeaves = new WeakMap<Element, Map<string, Element>>()
const MAX_LEAVES = 256

function remember(leaves: Map<string, Element>, id: string, element: Element): void {
  if (leaves.size >= MAX_LEAVES) leaves.clear()
  leaves.set(id, element)
}

export function findPreviewTextLeaf(container: HTMLElement, id: string): Element | null {
  return findPreviewTextLeafIn(container, container, id)
}

/**
 * Same O(1) cache as {@link findPreviewTextLeaf}, but on cache miss searches
 * only inside `scope` (e.g. a single paragraph/line element) instead of
 * walking the entire document container.
 */
export function findPreviewTextLeafIn(container: HTMLElement, scope: Element, id: string): Element | null {
  let leaves = mountedLeaves.get(container)
  if (leaves === undefined) {
    leaves = new Map()
    mountedLeaves.set(container, leaves)
  }
  const hit = leaves.get(id)
  if (hit && hit.getAttribute(TEXT_LEAF_ATTR) === id && scope.contains(hit)) return hit
  if (hit && !container.contains(hit)) leaves.delete(id)

  const escaped = id.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  const element = scope.querySelector(`[${TEXT_LEAF_ATTR}="${escaped}"]`)
  if (element) remember(leaves, id, element)
  return element
}

export function rekeyPreviewTextLeaf(container: HTMLElement, before: string, after: string, element: Element): void {
  const leaves = mountedLeaves.get(container)
  if (!leaves) return
  if (before !== after) leaves.delete(before)
  remember(leaves, after, element)
}
