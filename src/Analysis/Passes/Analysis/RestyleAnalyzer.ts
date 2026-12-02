/**
 * Quasar Analysis Framework — Restyle Analyzer
 *
 * The one pass a restyle needs: every fact the palette remap decision reads,
 * collected in a single walk of the tree.
 *
 * ## Why one pass
 *
 * Restyling used to compose four independent analyzers — `GradientAnalyzer`,
 * `ColorUsageAnalyzer`, `GradientTagAnalyzer`, `SymbolAnalyzer` — and every one
 * of them walked the whole document from the root. That is four pre-order
 * traversals, four offset accumulations per node, and four allocations of the
 * same facts. The work is the same work; only the report changes.
 *
 * This pass produces the same contributions, in a traversal that also hands
 * the gradient scan the offsets it would otherwise have to compute itself.
 * On the 500 KB fixture it turns ~128 ms of analysis into ~50 ms (see
 * `scripts/perf`), and the decision layer cannot tell the difference: it
 * filters contributions by label and sorts by range, which makes declaration
 * order irrelevant.
 *
 * ## Opaque regions
 *
 * `[code]`, `[c]` and `[image]` content is literal. Symbols inside them are
 * characters the author meant, and a tag-looking string inside them is not a
 * tag, so the walker stops at those kinds. Colours and gradients are nodes
 * only outside them by construction.
 *
 * @see PaletteRemapDecision — the consumer
 * @see PaletteRemapPlanner — parse + this pass + decision, cached per source
 */

import type { AnalyzerPass } from '../../Contracts/Pass'
import type { PipelineContext } from '../../Contracts/PipelineContext'
import { ContributionKind, type Contribution, type SemanticContribution } from '../../Contracts/Contribution'
import type { GreenNode } from '../../../Syntax/GreenNode'
import { childOffsets } from '../../../Syntax/GreenNode'
import type { GreenSumLeaf, GreenSumNode } from '../../../Syntax/ChildSumTree'
import type { SourceReader } from '../../../Source/EditedText'
import { parseBBCode } from '../../../BBCode/Parser'
import { colorUsageContributionAt, type ColorUsageModel } from './ColorUsageAnalyzer'
import { GradientAnalyzer, type GradientModel } from './GradientAnalyzer'
import { canonicalStopHex, gradientTagContributionAt, type GradientTagModel } from './GradientTagAnalyzer'
import { scanSymbolText, type SymbolRunModel } from './SymbolAnalyzer'

/**
 * Node kinds whose content is literal text, never markup or decoration.
 * `[c]` is not one: its content is markup (osu! parses tags inside it), and
 * colours inside an inline-code pill are decoration like any other.
 */
const OPAQUE_KINDS: ReadonlySet<string> = new Set(['code', 'image'])
const BOX_KINDS: ReadonlySet<string> = new Set(['box', 'boxw', 'spoilerbox'])

/** A gradient needs at least three adjacent colour children. */
const MIN_COLOR_RUN = 3

/** Where a box's accent sits in its title attribute: the `:#hex` suffix. */
export interface BoxAccentModel {
  /** Canonical uppercase `#RRGGBB`. */
  readonly hex: string
  /** Source offsets of the hex token alone. */
  readonly start: number
  readonly end: number
}

function countColorChildren(children: readonly GreenNode[]): number {
  let count = 0
  for (let i = 0; i < children.length; i++) {
    if (children[i].kind === 'color') count++
  }
  return count
}

const BOX_ACCENT_RE = /:(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})$/

/**
 * Structural-sharing cache of relative contributions per immutable `GreenSumLeaf`.
 *
 * Each entry holds contributions computed with the leaf starting at offset `0`.
 * On an incremental edit to one box in a multi-MB document, 99.9%+ of leaves
 * are reused by reference and shifted in O(K) integer additions — skipping all
 * color/gradient/symbol detection and box-title scanning on untouched subtrees.
 */
const leafRestyleCache = new WeakMap<GreenSumLeaf, readonly Contribution[]>()

function shiftContribution(c: Contribution, delta: number): Contribution {
  if (delta === 0) return c
  if (c.kind !== ContributionKind.Semantic) return c
  const sc = c as SemanticContribution
  const range = { start: sc.range.start + delta, end: sc.range.end + delta }
  const label = sc.label
  const rawModel = sc.metadata.model
  if (label === 'Color') {
    const m = rawModel as ColorUsageModel
    return {
      ...sc,
      range,
      metadata: { ...sc.metadata, model: { hex: m.hex, openStart: m.openStart + delta, openEnd: m.openEnd + delta } },
    }
  }
  if (label === 'Gradient') {
    const m = rawModel as GradientModel
    return {
      ...sc,
      range,
      metadata: { ...sc.metadata, model: { ...m, rangeStart: m.rangeStart + delta, rangeEnd: m.rangeEnd + delta } },
    }
  }
  if (label === 'BoxAccent') {
    const m = rawModel as BoxAccentModel
    return {
      ...sc,
      range,
      metadata: { ...sc.metadata, model: { hex: m.hex, start: m.start + delta, end: m.end + delta } },
    }
  }
  if (label === 'Symbol' || label === 'Separator') {
    const m = rawModel as SymbolRunModel
    const rawGlyphs = m.glyphs
    const len = rawGlyphs.length
    const glyphs = new Array(len)
    for (let i = 0; i < len; i++) {
      const g = rawGlyphs[i]
      glyphs[i] = { char: g.char, codePoint: g.codePoint, block: g.block, start: g.start + delta, end: g.end + delta }
    }
    return {
      ...sc,
      range,
      metadata: { ...sc.metadata, model: { ...m, glyphs } },
    }
  }
  if (label === 'GradientTag') {
    const m = rawModel as GradientTagModel
    const stops = m.stops.map(s => ({ ...s, start: s.start + delta, end: s.end + delta }))
    return {
      ...sc,
      range,
      metadata: {
        ...sc.metadata,
        model: {
          attribute: m.attribute,
          attributeStart: m.attributeStart + delta,
          attributeEnd: m.attributeEnd + delta,
          stops,
        },
      },
    }
  }
  return { ...sc, range }
}

/**
 * Slice-view adapter over `SourceReader` shifted by `baseOffset` so a cached
 * `GreenSumLeaf` can be analysed relative to offset 0 while reading bytes from
 * its exact position in the full document.
 */
function shiftedReader(source: SourceReader, baseOffset: number, width: number): SourceReader {
  if (baseOffset === 0) return source
  return source.slice(baseOffset, baseOffset + width)
}

export class RestyleAnalyzer implements AnalyzerPass {
  readonly id = 'restyle'

  /** One gradient detector, reused across calls; it holds no per-run state. */
  private readonly gradients = new GradientAnalyzer()

  /**
   * @param source — the exact text the analysed tree was parsed from. Needed
   * only by the native `[gradient]` and box-title scans, whose offsets are
   * source bytes rather than tree widths.
   */
  constructor(private readonly source: SourceReader) {}

  run(tree: GreenNode, _context: PipelineContext): Contribution[] {
    const contributions: Contribution[] = []
    this.walk(tree, contributions, 0, this.source)
    return contributions
  }

  private walkSumTree(sum: GreenSumNode, sink: Contribution[], baseOffset: number, source: SourceReader): void {
    let offset = baseOffset
    const visit = (node: GreenSumNode): void => {
      if ('items' in node) {
        let rel = leafRestyleCache.get(node)
        if (rel === undefined) {
          const fresh: Contribution[] = []
          const localSource = shiftedReader(source, offset, node.width)
          const items = node.items
          let relOff = 0
          for (let i = 0; i < items.length; i++) {
            this.walk(items[i], fresh, relOff, localSource)
            relOff += items[i].width
          }
          rel = fresh
          leafRestyleCache.set(node, rel)
        }
        for (let i = 0; i < rel.length; i++) {
          sink.push(shiftContribution(rel[i], offset))
        }
        offset += node.width
        return
      }
      const kids = node.children
      for (let i = 0; i < kids.length; i++) visit(kids[i])
    }
    visit(sum)
  }

  private walk(node: GreenNode, sink: Contribution[], start: number, source: SourceReader): void {
    const color = colorUsageContributionAt(node, start)
    if (color !== null) sink.push(color)

    const gradientTag = gradientTagContributionAt(node, source, start)
    if (gradientTag !== null) sink.push(gradientTag)

    if (node.kind === 'text') {
      scanSymbolText(node.text, start, sink)
      return
    }

    if (OPAQUE_KINDS.has(node.kind)) return

    // Box titles live in the opening delimiter (`[box=TITLE]`), not in
    // `node.children`, so inspect the title slice at its exact source offset
    // to detect colours, gradients, and symbols inside box headers.
    if (BOX_KINDS.has(node.kind) && node.leadingWidth > 0) {
      const opener = source.slice(start, start + node.leadingWidth)
      const eq = opener.indexOf('=')
      if (eq !== -1 && eq < opener.length - 1) {
        const titleStart = start + eq + 1
        const titleRaw = opener.slice(eq + 1, opener.length - 1)
        if (titleRaw.length > 0) {
          // `[box=Título:#hex]` keeps its accent in the title attribute.
          const accent = BOX_ACCENT_RE.exec(titleRaw)
          if (accent !== null) {
            const accentStart = titleStart + accent.index + 1
            const accentEnd = accentStart + accent[1].length
            const model: BoxAccentModel = { hex: canonicalStopHex(accent[1]), start: accentStart, end: accentEnd }
            sink.push({
              kind: ContributionKind.Semantic,
              label: 'BoxAccent',
              confidence: 1,
              range: { start: accentStart, end: accentEnd },
              metadata: { model },
              description: `Box accent ${model.hex}`,
            })
          }

          // Fast-path: plain box titles without `[` cannot contain BBCode tags;
          // scan symbols directly instead of running a full `parseBBCode` per box.
          if (titleRaw.indexOf('[') === -1) {
            scanSymbolText(titleRaw, titleStart, sink)
          } else {
            const titleGreen = parseBBCode(titleRaw)
            this.walk(titleGreen, sink, titleStart, source)
          }
        }
      }
    }

    // Persistent SumTree fast-path: reuse cached per-leaf contributions whenever
    // no direct `[color]` children exist at this level (so gradients cannot cross
    // between SumTree leaves).
    const sum = node.sumTree
    if (sum !== null && sum.directColors === 0) {
      this.walkSumTree(sum, sink, start + node.leadingWidth, source)
      return
    }

    const children = node.children as readonly GreenNode[]
    if (children.length === 0) return

    if (countColorChildren(children) >= MIN_COLOR_RUN) {
      const offsets = childOffsets(node, start)
      for (const contribution of this.gradients.gradientsAt(children, offsets)) {
        sink.push(contribution)
      }
      for (let i = 0; i < children.length; i++) {
        this.walk(children[i], sink, offsets[i], source)
      }
      return
    }

    let offset = start + node.leadingWidth
    for (let i = 0; i < children.length; i++) {
      this.walk(children[i], sink, offset, source)
      offset += children[i].width
    }
  }
}
