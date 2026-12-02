/**
 * Quasar Analysis Framework — Gradient Tag Analyzer
 *
 * Reports every native `[gradient=…]` tag, with the source offsets of each
 * colour in its stop list.
 *
 * ## Why GradientAnalyzer does not cover these
 *
 * `GradientAnalyzer` *infers* a gradient from a run of `[color]` tags — it has
 * to, because osu! has no gradient tag and an exported document spells every
 * ramp out one letter at a time. A native `[gradient]` needs no inference: the
 * tag states its stops, so there is nothing to score and nothing to doubt.
 * It was simply invisible to restyling, which only ever looked at `[color]`.
 *
 * ## What gets located, and why so finely
 *
 * The attribute is an effect parameter list — `#a, #b 40%, #c;easing=…;at=2`
 * (see `parseEffectParams`). Restyling must change the colours and nothing
 * else: an easing, a wave or an `at`/`of` fragment position rewritten in a
 * canonical spelling would change a gradient someone configured. So each
 * colour token gets its own offsets, and a consumer edits exactly those bytes.
 *
 * ## Why this pass takes the source
 *
 * Every other analyzer reads the tree alone. This one cannot: a green node
 * keeps its delimiter's *width* but not its bytes, and `node.text` is the
 * attribute after the parser trimmed it — `[gradient=#a,#b ]` reports `=#a,#b`
 * with nothing to say a space was dropped. Offsets derived from it land one
 * character off and splice the wrong bytes. So the delimiter is read from the
 * source the tree was parsed from, and a tag whose delimiter does not read
 * back as `[gradient…]` is skipped rather than guessed at.
 *
 * Whatever the author put between the tag name and the `=` (`[GRADIENT = …]`)
 * sits before the first colour and is never touched.
 *
 * Only `#RGB` and `#RRGGBB` are located. A named colour in a stop list is
 * left alone, for the same reason `ColorUsageAnalyzer` ignores `[color=red]`:
 * rewriting it means choosing a spelling the author did not use.
 *
 * @see PaletteRemapDecision — resamples these stops onto a palette
 * @see parseColorStops — the positions here are the ones the renderer uses
 */

import type { AnalyzerPass } from '../../Contracts/Pass'
import type { PipelineContext } from '../../Contracts/PipelineContext'
import type { Contribution } from '../../Contracts/Contribution'
import { ContributionKind } from '../../Contracts/Contribution'
import { GREEN_FLAG_LINT_UNCLEAN, type GreenNode } from '../../../Syntax/GreenNode'
import type { GreenSumNode } from '../../../Syntax/ChildSumTree'
import type { SourceReader } from '../../../Source/EditedText'
import { parseColorStops } from '../../../Utils/EffectMath'

// ── Types ─────────────────────────────────────────────────────────

export interface GradientTagStop {
  /** Uppercase `#RRGGBB`; a `#RGB` token is expanded. */
  readonly hex: string
  /** Where the stop sits along the ramp, 0–1, exactly as the renderer reads it. */
  readonly position: number
  /** Source offsets of the colour token alone — never its `40%` suffix. */
  readonly start: number
  readonly end: number
}

export interface GradientTagModel {
  /** Everything between the tag name and `]`, as written: ` = #a, #b;easing=easeInOut`. */
  readonly attribute: string
  /** Source offsets of {@link attribute}. */
  readonly attributeStart: number
  readonly attributeEnd: number
  /** Only the hex stops, in source order. */
  readonly stops: readonly GradientTagStop[]
}

const HEX_TOKEN = /^(\s*)(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3})(?![0-9A-Fa-f])/

/** `#abc` → `#AABBCC`; `#aabbcc` → `#AABBCC`. */
export function canonicalStopHex(token: string): string {
  const body = token.slice(1)
  const full = body.length === 3 ? body.replace(/./g, c => c + c) : body
  return `#${full.toUpperCase()}`
}

/**
 * Find the hex stops of a gradient attribute, offsets relative to it.
 *
 * Mirrors `parseEffectParams`: segments split on `;`, the one without an `=` is
 * the stop list, and a later stop list replaces an earlier one. Parts are
 * aligned with `parseColorStops` by skipping the same empty entries it drops.
 */
export function locateGradientStops(
  attribute: string,
): { hex: string; position: number; start: number; end: number }[] {
  const eq = attribute.indexOf('=')
  if (eq < 0) return []

  let found: { hex: string; position: number; start: number; end: number }[] = []
  let segmentStart = eq + 1

  for (const segment of attribute.slice(eq + 1).split(';')) {
    const isStopList = segment.trim() !== '' && !segment.includes('=')

    if (isStopList) {
      const positions = parseColorStops(segment.trim())
      const stops: typeof found = []
      let partStart = segmentStart
      let index = 0

      for (const part of segment.split(',')) {
        if (part.trim() !== '') {
          const match = HEX_TOKEN.exec(part)
          if (match && positions[index]) {
            const start = partStart + match[1].length
            stops.push({
              hex: canonicalStopHex(match[2]),
              position: positions[index].position,
              start,
              end: start + match[2].length,
            })
          }
          index++
        }
        partStart += part.length + 1
      }

      if (stops.length > 0) found = stops
    }

    segmentStart += segment.length + 1
  }

  return found
}

/** The tag name at the head of a delimiter, case as the parser accepts it. */
const GRADIENT_HEAD = /^\[gradient(?![a-z0-9_])/i

/**
 * The contribution for a native gradient tag at `start`, or `null`.
 *
 * Module-level for the same reason as its colour and symbol siblings: the
 * single-pass restyle analyzer must not grow a second notion of where a stop
 * is. `source` is needed because a green node keeps a delimiter's width, not
 * its bytes.
 */
export function gradientTagContributionAt(
  node: GreenNode,
  source: SourceReader,
  start: number,
): Contribution | null {
  if (node.kind !== 'gradient') return null
  const delimiter = source.slice(start, start + node.leadingWidth)
  const head = GRADIENT_HEAD.exec(delimiter)
  if (!head || !delimiter.endsWith(']')) return null

  const attribute = delimiter.slice(head[0].length, -1)
  const attributeStart = start + head[0].length
  const attributeEnd = attributeStart + attribute.length

  const stops = locateGradientStops(attribute).map(stop => ({
    ...stop,
    start: attributeStart + stop.start,
    end: attributeStart + stop.end,
  }))
  if (stops.length === 0) return null

  const model: GradientTagModel = {
    attribute,
    attributeStart,
    attributeEnd,
    stops,
  }

  return {
    kind: ContributionKind.Semantic,
    label: 'GradientTag',
    // Stated by the tag, not inferred from a run of colours.
    confidence: 1,
    range: { start, end: start + node.width },
    metadata: { model },
    description: `Gradient tag ${stops.map(s => s.hex).join(', ')}`,
  }
}

// ── Analyzer ──────────────────────────────────────────────────────

export class GradientTagAnalyzer implements AnalyzerPass {
  readonly id = 'gradient-tag'

  /** @param source — the exact text the analysed tree was parsed from. */
  constructor(private readonly source: string) {}

  run(tree: GreenNode, _context: PipelineContext): Contribution[] {
    const contributions: Contribution[] = []
    this.walk(tree, contributions, 0)
    return contributions
  }

  // ── Private ─────────────────────────────────────────────────────

  private walk(node: GreenNode, sink: Contribution[], start: number): void {
    // Every `gradient` node sets GREEN_FLAG_LINT_UNCLEAN; skip clean subtrees in O(1).
    if ((node.syntaxFlags & GREEN_FLAG_LINT_UNCLEAN) === 0) return
    const contribution = gradientTagContributionAt(node, this.source, start)
    if (contribution !== null) sink.push(contribution)

    const sum = node.sumTree
    if (sum !== null) {
      if ((sum.syntaxFlags & GREEN_FLAG_LINT_UNCLEAN) === 0) return
      let offset = start + node.leadingWidth
      const visitSum = (tree: GreenSumNode): void => {
        if ((tree.syntaxFlags & GREEN_FLAG_LINT_UNCLEAN) === 0) {
          offset += tree.width
          return
        }
        if ('items' in tree) {
          const items = tree.items
          for (let i = 0; i < items.length; i++) {
            const item = items[i]
            if ((item.syntaxFlags & GREEN_FLAG_LINT_UNCLEAN) !== 0) {
              this.walk(item, sink, offset)
            }
            offset += item.width
          }
          return
        }
        const kids = tree.children
        for (let i = 0; i < kids.length; i++) visitSum(kids[i])
      }
      visitSum(sum)
      return
    }

    const children = node.children as readonly GreenNode[]
    if (children.length === 0) return

    let offset = start + node.leadingWidth
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if ((child.syntaxFlags & GREEN_FLAG_LINT_UNCLEAN) !== 0) {
        this.walk(child, sink, offset)
      }
      offset += child.width
    }
  }
}
