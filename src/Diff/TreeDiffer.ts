/**
 * DocumentEngine — TreeDiffer
 *
 * Computes structural differences between two Red Trees.
 * Produces a list of DiffOperations that can be used for:
 * - Updating the UI with minimal DOM changes
 * - Syncing with collaboration servers
 * - Animation interpolation
 * - Undo/redo granularity
 *
 * Inspired by React's reconciliation and ProseMirror's diff.
 */

import { RedNode, isRedTreeMutated } from '../Syntax/RedNode'
import { redSumAt, type GreenSumNode } from '../Syntax/ChildSumTree'

// ─── Diff Kinds ────────────────────────────────────────────────

export type DiffKind =
  | 'insert'
  | 'delete'
  | 'update'
  | 'move'
  | 'preserve'

export interface DiffOperation {
  kind: DiffKind
  node: RedNode
  oldNode?: RedNode
  /** Index in parent */
  oldIndex?: number
  newIndex?: number
  /** Parent node ID */
  parentId?: string
}

export interface DiffResult {
  operations: DiffOperation[]
  /** Count by kind */
  stats: {
    inserts: number
    deletes: number
    updates: number
    moves: number
    preserves: number
  }
  /** Time taken in ms */
  duration: number
}

// ─── TreeDiffer ────────────────────────────────────────────────

export class TreeDiffer {
  /**
   * Compute the diff between two Red Trees.
   */
  diff(oldRoot: RedNode, newRoot: RedNode): DiffResult {
    const startTime = performance.now()
    const operations: DiffOperation[] = []
    const stats = { inserts: 0, deletes: 0, updates: 0, moves: 0, preserves: 0 }

    if (
      oldRoot === newRoot ||
      (oldRoot.green === newRoot.green && !isRedTreeMutated(oldRoot) && !isRedTreeMutated(newRoot))
    ) {
      stats.preserves += Math.max(0, oldRoot.green.nodeCount - 1)
      return {
        operations,
        stats,
        duration: performance.now() - startTime,
      }
    }

    this.diffNodeChildren(oldRoot, newRoot, operations, stats)

    return {
      operations,
      stats,
      duration: performance.now() - startTime,
    }
  }

  /**
   * Diff children of `oldParent` and `newParent`.
   *
   * When both parents are wide `RedSumTree`-backed unmutated nodes, skip
   * structurally identical prefix and suffix `GreenSumNode` branches in
   * O(log N) without materializing untouched `RedNode` subtrees.
   */
  private diffNodeChildren(
    oldParent: RedNode,
    newParent: RedNode,
    ops: DiffOperation[],
    stats: { inserts: number; deletes: number; updates: number; moves: number; preserves: number },
  ): void {
    const oldGreenTree = oldParent.green.sumTree
    const newGreenTree = newParent.green.sumTree
    if (
      oldGreenTree !== null &&
      newGreenTree !== null &&
      !isRedTreeMutated(oldParent) &&
      !isRedTreeMutated(newParent)
    ) {
      if (oldGreenTree === newGreenTree) {
        stats.preserves += oldGreenTree.nodeCount
        return
      }
      const { lo, oldHi, newHi, preservedNodes } = findDiffWindow(oldGreenTree, newGreenTree)
      stats.preserves += preservedNodes
      if (lo === oldHi && lo === newHi) return

      const oldSlice = sliceRedChildren(oldParent, lo, oldHi)
      const newSlice = sliceRedChildren(newParent, lo, newHi)
      this.diffChildren(oldSlice, newSlice, newParent, ops, stats, lo)
      return
    }

    if (oldParent.childCount === 0 && newParent.childCount === 0) return
    this.diffChildren(oldParent.children, newParent.children, newParent, ops, stats, 0)
  }

  private diffChildren(
    oldChildren: readonly RedNode[],
    newChildren: readonly RedNode[],
    parent: RedNode,
    ops: DiffOperation[],
    stats: { inserts: number; deletes: number; updates: number; moves: number; preserves: number },
    indexBase: number = 0,
  ): void {
    // Build maps for quick lookup
    const oldMap = new Map<string, RedNode>()
    const oldIndexMap = new Map<string, number>()
    for (let i = 0; i < oldChildren.length; i++) {
      const child = oldChildren[i]
      oldMap.set(child.id, child)
      oldIndexMap.set(child.id, indexBase + i)
    }

    const newMap = new Map<string, RedNode>()
    for (let i = 0; i < newChildren.length; i++) {
      const child = newChildren[i]
      newMap.set(child.id, child)
    }

    // Find deleted nodes (in old but not in new)
    const deletedNodes = new Map<string, RedNode>()
    for (const [id, node] of oldMap) {
      if (!newMap.has(id)) {
        deletedNodes.set(id, node)
      }
    }

    const unmatchedNewNodes: { newChild: RedNode; newIdx: number }[] = []

    // Process nodes that kept their ID
    for (let i = 0; i < newChildren.length; i++) {
      const newChild = newChildren[i]
      const newIdx = indexBase + i
      const oldChild = oldMap.get(newChild.id)

      if (!oldChild) {
        unmatchedNewNodes.push({ newChild, newIdx })
      } else {
        const oldIdx = oldIndexMap.get(newChild.id)!
        const identicalSubtree =
          oldChild === newChild ||
          (oldChild.green === newChild.green && !isRedTreeMutated(oldChild) && !isRedTreeMutated(newChild))

        if (oldIdx !== newIdx) {
          // Node moved
          const contentChanged = !identicalSubtree && this.nodeContentChanged(oldChild, newChild)
          if (contentChanged) {
            ops.push({
              kind: 'update',
              node: newChild,
              oldNode: oldChild,
              oldIndex: oldIdx,
              newIndex: newIdx,
              parentId: parent.id,
            })
            stats.updates++
          } else {
            ops.push({
              kind: 'move',
              node: newChild,
              oldNode: oldChild,
              oldIndex: oldIdx,
              newIndex: newIdx,
              parentId: parent.id,
            })
            stats.moves++
          }
          if (identicalSubtree) {
            stats.preserves += Math.max(0, oldChild.green.nodeCount - 1)
          } else if (oldChild.childCount > 0 || newChild.childCount > 0) {
            this.diffNodeChildren(oldChild, newChild, ops, stats)
          }
        } else {
          // Same position, check content
          const contentChanged = !identicalSubtree && this.nodeContentChanged(oldChild, newChild)
          if (contentChanged) {
            ops.push({
              kind: 'update',
              node: newChild,
              oldNode: oldChild,
              oldIndex: oldIdx,
              newIndex: newIdx,
              parentId: parent.id,
            })
            stats.updates++
          } else {
            ops.push({
              kind: 'preserve',
              node: newChild,
              oldNode: oldChild,
              oldIndex: oldIdx,
              newIndex: newIdx,
              parentId: parent.id,
            })
            stats.preserves++
          }

          if (identicalSubtree) {
            stats.preserves += Math.max(0, oldChild.green.nodeCount - 1)
          } else if (oldChild.childCount > 0 || newChild.childCount > 0) {
            this.diffNodeChildren(oldChild, newChild, ops, stats)
          }
        }
      }
    }

    // Attempt to pair unmatched inserts and deletes based on content
    const finalDeletes = new Set<string>(deletedNodes.keys())

    for (const { newChild, newIdx } of unmatchedNewNodes) {
      let matchedOldNode: RedNode | null = null
      let matchedOldId: string | null = null

      for (const [deletedId, deletedNode] of deletedNodes.entries()) {
        if (finalDeletes.has(deletedId) && this.nodesAreEquivalent(deletedNode, newChild)) {
          matchedOldNode = deletedNode
          matchedOldId = deletedId
          break
        }
      }

      if (matchedOldNode && matchedOldId) {
        finalDeletes.delete(matchedOldId)
        const oldIdx = oldIndexMap.get(matchedOldId)!
        if (oldIdx !== newIdx) {
          ops.push({
            kind: 'move',
            node: newChild,
            oldNode: matchedOldNode,
            oldIndex: oldIdx,
            newIndex: newIdx,
            parentId: parent.id,
          })
          stats.moves++
        } else {
          ops.push({
            kind: 'update', // Treat as update since ID changed
            node: newChild,
            oldNode: matchedOldNode,
            oldIndex: oldIdx,
            newIndex: newIdx,
            parentId: parent.id,
          })
          stats.updates++
        }

        if (matchedOldNode.childCount > 0 || newChild.childCount > 0) {
          this.diffNodeChildren(matchedOldNode, newChild, ops, stats)
        }
      } else {
        ops.push({
          kind: 'insert',
          node: newChild,
          newIndex: newIdx,
          parentId: parent.id,
        })
        stats.inserts++
      }
    }

    // Unmatched deletes remain deletes
    for (const deletedId of finalDeletes) {
      ops.push({
        kind: 'delete',
        node: deletedNodes.get(deletedId)!,
        oldIndex: oldIndexMap.get(deletedId),
        parentId: parent.id,
      })
      stats.deletes++
    }
  }

  /**
   * Check if a node's content has changed.
   */
  private nodeContentChanged(oldNode: RedNode, newNode: RedNode): boolean {
    if (oldNode.green === newNode.green && !isRedTreeMutated(oldNode) && !isRedTreeMutated(newNode)) {
      return false
    }
    if (oldNode.kind !== newNode.kind) return true
    if (oldNode.text !== newNode.text) return true
    if (oldNode.childCount !== newNode.childCount) return true
    return false
  }

  /**
   * Deep equality check for content equivalence when pairing unmatched nodes.
   */
  private nodesAreEquivalent(oldNode: RedNode, newNode: RedNode): boolean {
    if (oldNode.kind !== newNode.kind) return false
    if (oldNode.text !== newNode.text) return false
    if (oldNode.childCount !== newNode.childCount) return false
    if (!isRedTreeMutated(oldNode) && !isRedTreeMutated(newNode)) {
      if (oldNode.green === newNode.green) return true
      if (oldNode.green.width !== newNode.green.width) return false
      if (oldNode.green.nodeCount !== newNode.green.nodeCount) return false
      if (oldNode.green.syntaxFlags !== newNode.green.syntaxFlags) return false
    }
    const oldKids = oldNode.children
    const newKids = newNode.children
    for (let i = 0; i < oldKids.length; i++) {
      if (!this.nodesAreEquivalent(oldKids[i], newKids[i])) {
        return false
      }
    }
    return true
  }
}

/**
 * Find the minimal differing index window `[lo, oldHi)` vs `[lo, newHi)`
 * between two persistent `GreenSumNode` trees in O(log N) by skipping shared
 * prefix/suffix B-Tree branches by reference identity.
 */
function findDiffWindow(
  oldTree: GreenSumNode,
  newTree: GreenSumNode,
): { lo: number; oldHi: number; newHi: number; preservedNodes: number } {
  let lo = 0
  let preservedNodes = 0

  // Shared prefix descent when both trees share height (the common incremental case).
  const walkPrefix = (a: GreenSumNode, b: GreenSumNode): boolean => {
    if (a === b) {
      lo += a.count
      preservedNodes += a.nodeCount
      return true
    }
    if (a.height !== b.height) return false
    if ('items' in a && 'items' in b) {
      const len = Math.min(a.items.length, b.items.length)
      for (let i = 0; i < len; i++) {
        if (a.items[i] !== b.items[i]) return false
        lo++
        preservedNodes += a.items[i].nodeCount
      }
      return a.items.length === b.items.length
    }
    if (!('items' in a) && !('items' in b)) {
      const len = Math.min(a.children.length, b.children.length)
      for (let i = 0; i < len; i++) {
        if (!walkPrefix(a.children[i], b.children[i])) return false
      }
      return a.children.length === b.children.length
    }
    return false
  }
  walkPrefix(oldTree, newTree)

  let oldHi = oldTree.count
  let newHi = newTree.count

  const walkSuffix = (a: GreenSumNode, b: GreenSumNode): boolean => {
    if (a === b) {
      if (oldHi - a.count < lo || newHi - b.count < lo) return false
      oldHi -= a.count
      newHi -= b.count
      preservedNodes += a.nodeCount
      return true
    }
    if (a.height !== b.height) return false
    if ('items' in a && 'items' in b) {
      let ia = a.items.length - 1
      let ib = b.items.length - 1
      while (ia >= 0 && ib >= 0 && oldHi > lo && newHi > lo) {
        if (a.items[ia] !== b.items[ib]) return false
        oldHi--
        newHi--
        preservedNodes += a.items[ia].nodeCount
        ia--
        ib--
      }
      return ia < 0 && ib < 0
    }
    if (!('items' in a) && !('items' in b)) {
      let ia = a.children.length - 1
      let ib = b.children.length - 1
      while (ia >= 0 && ib >= 0 && oldHi > lo && newHi > lo) {
        if (!walkSuffix(a.children[ia], b.children[ib])) return false
        ia--
        ib--
      }
      return ia < 0 && ib < 0
    }
    return false
  }
  walkSuffix(oldTree, newTree)

  return { lo, oldHi, newHi, preservedNodes }
}

function sliceRedChildren(parent: RedNode, from: number, to: number): RedNode[] {
  const out: RedNode[] = []
  const redTree = parent.redTree
  if (redTree !== null) {
    const baseOffset = parent.innerStart
    for (let i = from; i < to; i++) {
      const child = redSumAt(redTree, i, baseOffset, parent)
      if (child !== undefined) out.push(child)
    }
    return out
  }
  for (let i = from; i < to; i++) {
    const child = parent.childAt(i)
    if (child !== undefined) out.push(child)
  }
  return out
}
