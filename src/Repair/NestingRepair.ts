import { RedNode, isRedTreeMutated } from '../Syntax/RedNode'
import {
  GREEN_FLAG_HAS_CROSSING,
  GREEN_FLAG_LINT_UNCLEAN,
  GREEN_FLAG_NON_CANONICAL_EXPORT,
  type GreenNode,
} from '../Syntax/GreenNode'
import type { GreenSumNode } from '../Syntax/ChildSumTree'
import { isUnclosedTag, openingTagName } from '../Semantic/SemanticAnalyzer'
import type { SurgicalEdit } from '../Reconciler/SurgicalReconciler'

/** A closing tag the source never opened, kept by the parser as literal text. */
export interface OrphanCloser {
  /** The tag name as written, lowercased. */
  tag: string
  /** Where the `[/tag]` sits in the source. */
  range: { start: number; end: number }
}

/** An opening tag the parser had to close on the author's behalf. */
export interface UnclosedOpener {
  tag: string
  /** Where its `[/tag]` belongs. */
  at: number
}

export interface NestingRepair {
  /** Deletions for the orphans and insertions for the missing closers. */
  edits: SurgicalEdit[]
  orphans: OrphanCloser[]
  unclosed: UnclosedOpener[]
  /** The repaired source, for callers that want it whole. */
  source: string
  hasChanges: boolean
}

/**
 * A `[/tag]` that closed nothing.
 *
 * The parser leaves two traces, and both are damage this repairs:
 *
 *  - `discarded_tag`, a closer that arrived after its tag had already been
 *    auto-closed. The node exists only to own its range;
 *  - a text leaf whose whole content is a closing tag — a closer that never
 *    had an opener at all, kept as text so no character belongs to nothing.
 */
const CLOSING_TAG = /^\[\/([a-zA-Z][a-zA-Z0-9]*)\]$/

/**
 * Repairs BBCode nesting without touching a byte the author wrote elsewhere.
 *
 * Two kinds of damage, two kinds of edit:
 *
 *  - a closing tag with no opener is deleted, because that is what osu! does
 *    with it — Quasar renders it as literal text, which is the one place the
 *    two disagree (see `Tests/OsuNestingFidelity.test.ts`);
 *  - an opener the parser had to close silently gets its `[/tag]` written in,
 *    at the offset the parser already chose.
 *
 * Crossed tags need no rule of their own. `[a][b]x[/a][/b]` already parses to
 * the same tree as `[a][b]x[/b][/a]`; removing the leftover `[/b]` is all the
 * repair it takes.
 *
 * Deliberately *not* an export of the tree. Round-tripping through
 * `BBCodeExporter` also yields balanced BBCode, but it rewrites the whole
 * document — re-spelling attributes, collapsing spacing — and none of that is
 * a change the author asked for. Edits keep the blast radius at the damage.
 */
/**
 * The last result per tree. Monaco asks for code actions on every cursor move
 * and every edit, but the tree only changes on an edit: repeating the walk over
 * an unchanged tree was ~1 s per 30 s of typing on a 1 M character document.
 * Keyed by the root node, so a new tree is a miss by construction, and checked
 * against `source` so a caller passing different text for the same tree is too.
 */
const lastResult = new WeakMap<RedNode, { source: string; result: NestingRepair }>()

export function repairNesting(source: string, root: RedNode | null): NestingRepair {
  if (root) {
    const cached = lastResult.get(root)
    if (cached && cached.source === source) return cached.result
  }
  const result = computeNestingRepair(source, root)
  if (root) lastResult.set(root, { source, result })
  return result
}

const REPAIR_CANDIDATE_MASK =
  GREEN_FLAG_LINT_UNCLEAN | GREEN_FLAG_NON_CANONICAL_EXPORT | GREEN_FLAG_HAS_CROSSING

function computeNestingRepair(source: string, root: RedNode | null): NestingRepair {
  const orphans: OrphanCloser[] = []
  const unclosed: UnclosedOpener[] = []

  if (root) {
    const inspect = (node: RedNode): void => {
      if (node.kind === 'discarded_tag') {
        const match = CLOSING_TAG.exec(node.text)
        if (match) {
          orphans.push({
            tag: match[1].toLowerCase(),
            range: { start: node.range.start, end: node.range.end },
          })
        }
        return
      }
      if (node.kind === 'text') {
        const match = CLOSING_TAG.exec(node.text)
        // The range check keeps a literal the author typed inside `[code]` out
        // of this: there the text is content, not a delimiter in the source.
        if (match && source.slice(node.range.start, node.range.end) === node.text) {
          orphans.push({
            tag: match[1].toLowerCase(),
            range: { start: node.range.start, end: node.range.end },
          })
        }
        return
      }
      if (isUnclosedTag(node, source)) {
        const tag = openingTagName(node, source)
        if (tag) unclosed.push({ tag, at: node.range.end })
      }
    }

    if (!isRedTreeMutated(root)) {
      const walkPruned = (node: RedNode): void => {
        inspect(node)
        const green: GreenNode = node.green
        const sumTree = green.sumTree
        if (sumTree !== null) {
          if ((sumTree.syntaxFlags & REPAIR_CANDIDATE_MASK) === 0) return
          const visitSum = (tree: GreenSumNode, baseIdx: number): void => {
            if ((tree.syntaxFlags & REPAIR_CANDIDATE_MASK) === 0) return
            if ('items' in tree) {
              const items = tree.items
              for (let i = 0; i < items.length; i++) {
                if ((items[i].syntaxFlags & REPAIR_CANDIDATE_MASK) !== 0) {
                  const child = node.childAt(baseIdx + i)
                  if (child !== undefined) walkPruned(child)
                }
              }
              return
            }
            const kids = tree.children
            let idx = baseIdx
            for (let i = 0; i < kids.length; i++) {
              const c = kids[i]
              if ((c.syntaxFlags & REPAIR_CANDIDATE_MASK) !== 0) visitSum(c, idx)
              idx += c.count
            }
          }
          visitSum(sumTree, 0)
          return
        }
        const gKids = green.children
        for (let i = 0; i < gKids.length; i++) {
          if ((gKids[i].syntaxFlags & REPAIR_CANDIDATE_MASK) !== 0) {
            const child = node.childAt(i)
            if (child !== undefined) walkPruned(child)
          }
        }
      }
      walkPruned(root)
    } else {
      root.walk(inspect)
    }
  }

  const edits: SurgicalEdit[] = [
    ...orphans.map(o => ({ start: o.range.start, end: o.range.end, text: '' })),
    ...unclosed.map(u => ({ start: u.at, end: u.at, text: `[/${u.tag}]` })),
  ]

  // Bottom-to-top, so an earlier range is still valid once a later one applied.
  const ordered = [...edits].sort((a, b) => b.start - a.start || b.end - a.end)

  // `source` is a getter: rebuilding the whole document costs one `slice` per
  // edit, and the editor's code-action path only reads the edits. Whoever does
  // want the repaired text pays for it once.
  let repaired: string | undefined
  return {
    edits: ordered,
    orphans,
    unclosed,
    get source() {
      if (repaired === undefined) {
        repaired = source
        for (const edit of ordered) {
          repaired = repaired.slice(0, edit.start) + edit.text + repaired.slice(edit.end)
        }
      }
      return repaired
    },
    hasChanges: ordered.length > 0,
  }
}
