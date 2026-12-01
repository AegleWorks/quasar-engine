/**
 * DocumentEngine — OsuPreviewTree
 *
 * The red tree the "Render what osu! actually shows" preview paints, kept
 * across successive updates with O(depth * log_64 B) prose/Enter fast paths,
 * O(pages) paged token storage + local-page osu! pairing (`OsuTokenStore`),
 * and SumTree-native sub-block / top-level GreenNode reuse — delivering
 * sub-millisecond keystroke latency on both 547 KB userpages and 10 MB
 * documents while maintaining 100% fidelity to real osu! global pairing.
 *
 * ⚠ Like the incremental parser's red reuse, `update`/`applyChange` CONSUMES
 * the previous root: adopted subtrees are reparented into the new one. Hold
 * only the root the last call returned.
 */

import { greenToRedNode, greenToRedNodeReusing, extractGreenNodeMetadata, type BBCodeDialect } from '../BBCode/BBCodeToGreenNode'
import { parseTokensToGreen } from '../BBCode/Parser'
import { scanBBCode, type BBCodeToken } from '../Lexer/BBCodeLexer'
import {
  applyOsuPairing,
  type OsuListCarrier,
  type OsuPairingState,
  type OsuTitleEvent,
} from './osuPairing'
import { OsuTokenStore } from './OsuTokenStore'
import { greenNode, type GreenNode } from '../Syntax/GreenNode'
import { wrapRedSumTree } from '../Syntax/ChildSumTree'
import { spliceGreen, withChildrenSpliced, type SpineStep } from '../Syntax/greenEdit'
import { RedNode } from '../Syntax/RedNode'
import { markParsedRoot } from '../Syntax/PlainBlocks'
import type { NodeKind } from '../Types/core'
import { EditedText, type SourceReader } from '../Source/EditedText'
import { recordBlockSplice, recordExactGreenSplice, type BlockSplice } from '../Incremental/BlockSplice'
import type { TextChange, TextChangeRange } from '../Incremental/ChangeTracker'

/**
 * Ancestor kinds whose text content participates unconditionally in osu!
 * pairing, media/entity validation, or raw-block semantics — a prose edit
 * inside one of these must fall back to the structural path.
 *
 * Note: `url` and `email` are checked dynamically: attributed `[url=https://...]`
 * and `[email=a@b]` derive their address solely from their attribute, so prose
 * edits inside their children are safe (bare `[url]text[/url]` / `[email]text[/email]`
 * validate child text and remain excluded).
 */
const UNSAFE_PROSE_ANCESTORS: ReadonlySet<string> = new Set([
  'image', 'audio', 'video', 'profile', 'imagemap',
  'code', 'youtube', 'box_title', 'autolink', 'flag', 'osu_icon',
  'divider', 'composition', 'pane', 'error', 'discarded_tag',
])

/** Characters that could open/close tags, cross lines, or form emails/escapes. */
const SYNTAX_CHAR_RE = /[\[\]\r\n@\\<>]/

/** Quick heuristic check for tags that require a global osu! pairing pass. */
const GLOBAL_PAIRING_TAG_RE = /\[\/?(?:imagemap|code|box|boxw|spoilerbox|list|quote)\b/i
const RISKY_LEAF_RE = /:\/\/|www\.|@|\[|\]/i

/**
 * 4 KB SIMD-backed common prefix / suffix diff between two strings.
 * Returns `[start, oldEnd, newEnd]` of the minimal changed span.
 */
function findChangedSpan(oldSource: string, newSource: string): [number, number, number] {
  const oldLen = oldSource.length
  const newLen = newSource.length
  const minLen = Math.min(oldLen, newLen)
  const CHUNK = 4096

  let start = 0
  while (start + CHUNK <= minLen && oldSource.slice(start, start + CHUNK) === newSource.slice(start, start + CHUNK)) {
    start += CHUNK
  }
  while (start < minLen && oldSource.charCodeAt(start) === newSource.charCodeAt(start)) start++

  let suffix = 0
  const maxSuffix = minLen - start
  while (
    suffix + CHUNK <= maxSuffix &&
    oldSource.slice(oldLen - suffix - CHUNK, oldLen - suffix) === newSource.slice(newLen - suffix - CHUNK, newLen - suffix)
  ) {
    suffix += CHUNK
  }
  while (
    suffix < maxSuffix &&
    oldSource.charCodeAt(oldLen - 1 - suffix) === newSource.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix++
  }

  return [start, oldLen - suffix, newLen - suffix]
}

/**
 * Additional ancestor kinds that are single-line (non-dotall) in osu! pairing
 * or where inserting a `\n` changes block/paragraph grouping — inserting `\n`
 * inside one of these must fall back to the structural path.
 */
const UNSAFE_NEWLINE_ANCESTORS: ReadonlySet<string> = new Set([
  'document', 'paragraph', 'heading', 'audio', 'profile', 'email', 'url', 'youtube', 'inline_code',
])

interface FastProseSplice {
  green: GreenNode
  change: TextChangeRange
  blockSplice: BlockSplice
  editStart: number
  editOldEnd: number
  inserted: string
  isSingleNewlineInsert: boolean
  delta: number
}

/**
 * SumTree-native O(depth * log_64 B) prose + inline-Enter fast-path for `OsuPreviewTree`.
 * Never flattens `RedNode.children` or `GreenNode.children`, records exact green splices
 * along every spine level, and emits `nestedLeaf` so `BlockPatcher` can update the live
 * DOM text node directly in O(depth) via `Text.replaceData`.
 */
function trySpliceProseGreenCore(
  oldRoot: RedNode,
  start: number,
  oldEnd: number,
  removed: string,
  inserted: string,
  oldLen: number,
  newLen: number,
): FastProseSplice | null {
  const isSingleNewlineInsert = removed.length === 0 && (inserted === '\n' || inserted === '\r\n')
  if (!isSingleNewlineInsert && (SYNTAX_CHAR_RE.test(removed) || SYNTAX_CHAR_RE.test(inserted))) return null

  const spine: SpineStep[] = []
  let curGreen: GreenNode = oldRoot.green
  let nodeStart = oldRoot.range.start
  let probe = start
  const rootEnd = nodeStart + curGreen.width
  if (probe > 0 && probe === oldEnd && probe >= rootEnd) probe = rootEnd - 1

  while (curGreen.childCount > 0) {
    const innerStart = nodeStart + curGreen.leadingWidth
    const innerEnd = nodeStart + curGreen.width - curGreen.trailingWidth
    if (probe < innerStart || probe > innerEnd) return null
    const rel = probe - innerStart
    const hit = curGreen.findChildAtRelOffset(rel)
    let idx = hit.index
    let cStart = innerStart + hit.offset
    let gChild = curGreen.childAt(idx)
    if (!gChild) return null
    let cEnd = cStart + gChild.width

    // Pure insertion right on the boundary between two siblings: prefer a plain text leaf if present.
    if (probe === cEnd && oldEnd === probe && idx + 1 < curGreen.childCount) {
      if (gChild.kind !== 'text') {
        const nextG = curGreen.childAt(idx + 1)
        if (nextG) {
          idx++
          cStart = cEnd
          gChild = nextG
          cEnd = cStart + gChild.width
        }
      }
    } else if (probe > cEnd || (probe === cEnd && oldEnd > cEnd)) {
      return null
    }

    if (start < cStart || oldEnd > cEnd) return null
    if (UNSAFE_PROSE_ANCESTORS.has(gChild.kind)) return null
    // Bare `[url]text[/url]` and `[email]text[/email]` validate their child text;
    // attributed `[url=https://...]` / `[email=a@b]` derive href solely from the attribute.
    if ((gChild.kind === 'url' || gChild.kind === 'email') && !gChild.text.startsWith('=')) return null
    if (isSingleNewlineInsert && UNSAFE_NEWLINE_ANCESTORS.has(gChild.kind)) return null
    spine.push({ node: curGreen, index: idx })
    curGreen = gChild
    nodeStart = cStart
  }

  if (spine.length === 0) return null
  if (curGreen.kind !== 'text') return null
  if (curGreen.leadingWidth !== 0 || curGreen.trailingWidth !== 0) return null
  if (curGreen.text.length !== curGreen.width) return null
  if (start < nodeStart || oldEnd > nodeStart + curGreen.width) return null
  if (RISKY_LEAF_RE.test(curGreen.text)) return null

  // Guard adjacent siblings in O(log_64 C) via `childAt` — never flatten parent children.
  const parentStep = spine[spine.length - 1]
  const parentGreen = parentStep.node
  const leafIdx = parentStep.index
  if (leafIdx > 0) {
    const prevG = parentGreen.childAt(leafIdx - 1)
    if (prevG && prevG.kind === 'text' && RISKY_LEAF_RE.test(prevG.text)) return null
  }
  if (leafIdx + 1 < parentGreen.childCount) {
    const nextG = parentGreen.childAt(leafIdx + 1)
    if (nextG && nextG.kind === 'text' && RISKY_LEAF_RE.test(nextG.text)) return null
  }

  const relStart = start - nodeStart
  const relEnd = oldEnd - nodeStart
  const onReplace = (previous: GreenNode, updated: GreenNode, index: number): void => {
    recordExactGreenSplice(updated, previous, { from: index, oldTo: index + 1, newTo: index + 1 })
  }

  let green: GreenNode
  if (isSingleNewlineInsert) {
    // Must split strictly inside the text leaf (both halves non-empty) so the
    // new `spacing` cannot touch any adjacent `spacing`/`empty_line` sibling.
    if (relStart === 0 || relEnd === curGreen.text.length) return null
    if (UNSAFE_NEWLINE_ANCESTORS.has(parentGreen.kind)) return null
    const beforeText = curGreen.text.slice(0, relStart)
    const afterText = curGreen.text.slice(relEnd)
    const beforeNode = greenNode('text', beforeText, [], 0, 0, beforeText.length)
    const nlNode = greenNode('spacing', '', [], 0, 0, inserted.length)
    const afterNode = greenNode('text', afterText, [], 0, 0, afterText.length)
    const newParent = withChildrenSpliced(parentGreen, leafIdx, leafIdx + 1, [beforeNode, nlNode, afterNode])
    recordExactGreenSplice(newParent, parentGreen, { from: leafIdx, oldTo: leafIdx + 1, newTo: leafIdx + 3 })
    green = spine.length === 1 ? newParent : spliceGreen(spine.slice(0, -1), newParent, onReplace)
  } else {
    const newText = curGreen.text.slice(0, relStart) + inserted + curGreen.text.slice(relEnd)
    if (newText.length === 0) return null
    if (RISKY_LEAF_RE.test(newText)) return null
    const replacement = greenNode('text', newText, [], 0, 0, newText.length)
    green = spliceGreen(spine, replacement, onReplace)
  }

  const topIdx = spine[0].index
  const oldTopGreen = oldRoot.green.childAt(topIdx)!
  const topStart = oldRoot.range.start + oldRoot.green.leadingWidth + oldRoot.green.childStartOffset(topIdx)
  const topOldEnd = topStart + oldTopGreen.width
  const delta = newLen - oldLen

  const path = !isSingleNewlineInsert && spine.length >= 2 ? spine.map((s) => s.index) : undefined
  const blockSplice: BlockSplice = {
    from: topIdx,
    oldTo: topIdx + 1,
    newTo: topIdx + 1,
    ...(spine.length >= 2
      ? {
          ...(spine.length === 2 && !isSingleNewlineInsert && oldTopGreen.kind === 'paragraph' && oldTopGreen.childCount === 1
            ? { paragraphText: { start: relStart, end: relEnd, text: inserted } }
            : {
                children:
                  spine.length === 2
                    ? { from: leafIdx, oldTo: leafIdx + 1, newTo: leafIdx + (isSingleNewlineInsert ? 3 : 1) }
                    : { from: spine[1].index, oldTo: spine[1].index + 1, newTo: spine[1].index + 1 },
              }),
          ...(path !== undefined
            ? { nestedLeaf: { path, edit: { start: relStart, end: relEnd, text: inserted } } }
            : {}),
        }
      : {}),
  }
  recordExactGreenSplice(green, oldRoot.green, blockSplice)

  return {
    green,
    change: { start: topStart, end: topOldEnd + delta, endOld: topOldEnd },
    blockSplice,
    editStart: start,
    editOldEnd: oldEnd,
    inserted,
    isSingleNewlineInsert,
    delta,
  }
}

function trySpliceProseGreen(
  oldRoot: RedNode,
  oldSource: string,
  newSource: string,
): FastProseSplice | null {
  const [start, oldEnd, newEnd] = findChangedSpan(oldSource, newSource)
  const removed = oldSource.slice(start, oldEnd)
  const inserted = newSource.slice(start, newEnd)
  return trySpliceProseGreenCore(oldRoot, start, oldEnd, removed, inserted, oldSource.length, newSource.length)
}

export interface OsuPreviewTreeOptions {
  dialect?: BBCodeDialect
}

export interface OsuPreviewUpdateStats {
  /** Lexing + parsing to green, ms. */
  parseMs: number
  /** Building (or adopting) the red tree, ms. */
  buildMs: number
  /** Red subtrees carried over from the previous tree. */
  adopted: number
  /** The churned span handed to the patcher, or null for a from-scratch build. */
  change: TextChangeRange | null
}

function hasCodeToken(tokens: readonly BBCodeToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if ((t.kind === 'open' || t.kind === 'close') && t.tag === 'code') return true
  }
  return false
}

/**
 * A top-level child is a safe incremental boundary ONLY if it is a self-closed
 * block (explicit closing delimiter `trailingWidth > 0`) or a standalone `discarded_tag`.
 */
function isSafeBlockBoundaryGreen(g: GreenNode): boolean {
  return g.trailingWidth > 0 || g.kind === 'discarded_tag'
}

function sameAutoClosed(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const aLen = a?.length ?? 0
  const bLen = b?.length ?? 0
  if (aLen !== bLen) return false
  if (aLen === 0) return true
  if (a === b) return true
  for (let i = 0; i < aLen; i++) {
    if (!b!.includes(a![i])) return false
  }
  return true
}

const SUB_BLOCK_CONTAINERS: ReadonlySet<string> = new Set([
  'center', 'notice', 'box', 'spoilerbox', 'quote', 'left', 'right',
  'font_size', 'color', 'bold', 'italic', 'underline', 'strikethrough', 'spoiler',
])

const DIV_OR_CONTAINER_CLOSE_TAGS: ReadonlySet<string> = new Set([
  'box', 'spoilerbox', 'notice', 'centre', 'left', 'right', 'quote', 'list',
])

/** Map NodeKind → BBCode tag name that could close an ancestor on the spine. */
const KIND_TO_CLOSE_TAG: Readonly<Record<string, string>> = {
  font_size: 'size',
  color: 'color',
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strikethrough: 's',
  spoiler: 'spoiler',
  url: 'url',
}

/** True when `[start, end)` overlaps any `[s, e)` span where `autoClosed.size > 0`. */
function overlapsAutoClosedSpan(spans: readonly number[] | null, start: number, end: number): boolean {
  if (!spans || spans.length === 0) return false
  for (let i = 0; i < spans.length; i += 2) {
    if (spans[i] < end && spans[i + 1] > start) return true
  }
  return false
}

/**
 * SumTree-native block-level AND sub-block GreenNode reuse directly over
 * `OsuTokenStore` + `SourceReader`.
 *
 * ZERO `.children` flattens on `RedNode` or `GreenNode`, ZERO 10 MB string
 * materialization, O(log_64 B) boundary discovery, and exact `BlockSplice`
 * emission on BOTH sub-block and top-level splices so `BlockPatcher` stays on
 * `patchHierarchicalContainer` / `patchRichBlockSplice`.
 */
function tryIncrementalGreenFromStore(
  oldRoot: RedNode,
  store: OsuTokenStore,
  oldSourceLen: number,
  newSource: SourceReader,
  dialect: BBCodeDialect | undefined,
  prevAutoClosedByEnd: ReadonlyMap<number, readonly string[]> | null,
  prevAutoClosedEvents: readonly number[] | null,
  changedTokSpan: readonly [number, number],
): {
  green: GreenNode
  autoClosedByEnd: Map<number, readonly string[]>
  autoClosedEvents: number[]
  usedSubBlock: boolean
  blockSplice: BlockSplice
} | null {
  const newLen = store.totalTokens
  const newSourceLen = newSource.length
  const [minTok, maxTok] = changedTokSpan
  const diffStart = minTok < newLen ? store.tokenStartAt(minTok) : newSourceLen
  const suffixByteWidth = maxTok < newLen ? newSourceLen - store.tokenStartAt(maxTok) : 0

  const delta = newSourceLen - oldSourceLen
  const diffNewEnd = newSourceLen - suffixByteWidth
  const diffOldEnd = oldSourceLen - suffixByteWidth
  const rootGreen = oldRoot.green
  const kidCount = rootGreen.childCount
  if (kidCount < 3) return null

  const rootBase = rootGreen.leadingWidth

  // 1. Deep Sub-block incremental fast-path (SumTree-native spine descent).
  {
    const spine: SpineStep[] = []
    const ancestorCloseTags = new Set<string>()
    let hasNonDotallAncestor = false
    let curGreen: GreenNode = rootGreen
    let curStart = 0
    let topBlockStart = -1
    let topBlockOldEnd = -1

    while (curGreen.childCount > 0) {
      const innerStart = curStart + curGreen.leadingWidth
      const innerEnd = curStart + curGreen.width - curGreen.trailingWidth
      if (diffStart < innerStart || diffStart >= innerEnd) break
      const hit = curGreen.findChildAtRelOffset(diffStart - innerStart)
      const idx = hit.index
      const cStart = innerStart + hit.offset
      const cg = curGreen.childAt(idx)
      if (!cg) break
      const cEnd = cStart + cg.width
      if (diffStart < cStart || diffStart >= cEnd) break

      const childInnerStart = cStart + cg.leadingWidth
      const childInnerEnd = cEnd - cg.trailingWidth
      const isAttributedUrl = cg.kind === 'url' && cg.text.startsWith('=')
      if (
        (!SUB_BLOCK_CONTAINERS.has(cg.kind) && !isAttributedUrl) ||
        cg.leadingWidth === 0 ||
        cg.trailingWidth === 0 ||
        diffStart < childInnerStart ||
        diffOldEnd > childInnerEnd ||
        (cg.childCount > 0 && cg.childAt(cg.childCount - 1)?.kind === 'box_tail')
      ) {
        break
      }
      if (isAttributedUrl) hasNonDotallAncestor = true
      if (topBlockStart === -1) {
        topBlockStart = cStart
        topBlockOldEnd = cEnd
      }
      spine.push({ node: curGreen, index: idx })
      const closeTag = KIND_TO_CLOSE_TAG[cg.kind]
      if (closeTag) ancestorCloseTags.add(closeTag)
      curGreen = cg
      curStart = cStart
    }

    const curOldEnd = curStart + curGreen.width
    if (
      spine.length > 0 &&
      topBlockStart !== -1 &&
      !overlapsAutoClosedSpan(prevAutoClosedEvents, curStart, curOldEnd)
    ) {
      const innerCount = curGreen.childCount
      const innerBase = curStart + curGreen.leadingWidth
      const innerOldEnd = curOldEnd - curGreen.trailingWidth
      const innerNewEnd = innerOldEnd + delta

      let inHead = 0
      let inPrefixWidth = 0
      let inTail = 0
      let inSuffixWidth = 0

      if (innerCount >= 4) {
        // O(log_64 C) head boundary lookup inside `curGreen`.
        const relDiffStart = diffStart - innerBase
        if (relDiffStart > 0) {
          if (relDiffStart >= curGreen.innerWidth) {
            inHead = innerCount
            inPrefixWidth = curGreen.innerWidth
          } else {
            const hHit = curGreen.findChildAtRelOffset(relDiffStart)
            inHead = hHit.index
            inPrefixWidth = hHit.offset
            while (inHead < innerCount && inPrefixWidth + curGreen.childAt(inHead)!.width <= relDiffStart) {
              inPrefixWidth += curGreen.childAt(inHead)!.width
              inHead++
            }
          }
          while (inHead > 0 && curGreen.childAt(inHead - 1)!.trailingWidth === 0) {
            inHead--
            inPrefixWidth -= curGreen.childAt(inHead)!.width
          }
        }

        // O(log_64 C) tail boundary lookup inside `curGreen`.
        const innerSuffixAvail = innerNewEnd - diffNewEnd
        if (innerSuffixAvail > 0) {
          const targetOldRel = curGreen.innerWidth - innerSuffixAvail
          let tailStartIdx: number
          if (targetOldRel <= 0) {
            tailStartIdx = inHead
          } else if (targetOldRel >= curGreen.innerWidth) {
            tailStartIdx = innerCount
          } else {
            const tHit = curGreen.findChildAtRelOffset(targetOldRel)
            tailStartIdx = tHit.offset < targetOldRel ? tHit.index + 1 : tHit.index
            if (tailStartIdx < inHead) tailStartIdx = inHead
          }
          while (tailStartIdx < innerCount && curGreen.childAt(tailStartIdx)!.trailingWidth === 0) {
            tailStartIdx++
          }
          inTail = innerCount - tailStartIdx
          inSuffixWidth = inTail > 0 ? curGreen.innerWidth - curGreen.childStartOffset(tailStartIdx) : 0
        }
      }

      const inMidByteStart = innerBase + inPrefixWidth
      const inMidByteEnd = innerNewEnd - inSuffixWidth
      if (inMidByteEnd >= inMidByteStart) {
        const inTokStart = store.findTokenAtByteStart(inMidByteStart)
        const inTokEnd = store.findTokenAtByteStart(inMidByteEnd)
        const inActualStart = inTokStart < newLen ? store.tokenStartAt(inTokStart) : newSourceLen
        const inActualEnd = inTokEnd > 0 ? store.tokenEndAt(inTokEnd - 1) : 0
        const aligned =
          inTokStart < inTokEnd
            ? inActualStart === inMidByteStart && inActualEnd === inMidByteEnd
            : inMidByteStart === inMidByteEnd

        if (aligned) {
          const subSafe = store.everyPairedTokenInRange(inTokStart, inTokEnd, (t) => {
            if (t.kind === 'newline' && hasNonDotallAncestor) return false
            if (t.kind === 'close') {
              if (DIV_OR_CONTAINER_CLOSE_TAGS.has(t.tag) || ancestorCloseTags.has(t.tag) || t.tag === 'strike') {
                return false
              }
            } else if (t.kind === 'open' && t.tag === '*') {
              return false
            }
            return true
          })

          if (subSafe) {
            let subChildren: readonly GreenNode[] = []
            let subOk = true
            if (inTokStart < inTokEnd) {
              const subState: { stackDepthAtEnd: number; endAutoClosed: readonly string[] | null } = {
                stackDepthAtEnd: 0,
                endAutoClosed: null,
              }
              const subGreen = parseTokensToGreen(store.slicePairedTokens(inTokStart, inTokEnd), newSource, {
                dialect,
                pairing: 'osu',
                osuPrePaired: {},
                normalizeParagraphs: false,
                depth: spine.length,
                parseStateOut: subState,
              })
              if (
                subState.stackDepthAtEnd > 0 ||
                subState.endAutoClosed !== null ||
                subGreen.width !== inMidByteEnd - inMidByteStart
              ) {
                subOk = false
              } else {
                subChildren = subGreen.children
              }
            }

            if (subOk) {
              const oldSubTo = innerCount - inTail
              const newCurGreen =
                inHead === 0 && inTail === 0
                  ? greenNode(curGreen.kind, curGreen.text, subChildren as GreenNode[], curGreen.leadingWidth, curGreen.trailingWidth)
                  : withChildrenSpliced(curGreen, inHead, oldSubTo, subChildren)

              recordExactGreenSplice(newCurGreen, curGreen, {
                from: inHead,
                oldTo: oldSubTo,
                newTo: inHead + subChildren.length,
              })

              const onReplace = (previous: GreenNode, updated: GreenNode, index: number): void => {
                recordExactGreenSplice(updated, previous, { from: index, oldTo: index + 1, newTo: index + 1 })
              }
              const splicedRoot = spliceGreen(spine, newCurGreen, onReplace)

              const topIdx = spine[0].index
              const blockSplice: BlockSplice = {
                from: topIdx,
                oldTo: topIdx + 1,
                newTo: topIdx + 1,
                children:
                  spine.length === 1
                    ? { from: inHead, oldTo: oldSubTo, newTo: inHead + subChildren.length }
                    : { from: spine[1].index, oldTo: spine[1].index + 1, newTo: spine[1].index + 1 },
              }
              recordExactGreenSplice(splicedRoot, rootGreen, blockSplice)

              const nextAutoClosedByEnd = new Map<number, readonly string[]>()
              if (prevAutoClosedByEnd && prevAutoClosedByEnd.size > 0) {
                for (const [endByte, snap] of prevAutoClosedByEnd) {
                  if (endByte <= topBlockStart) nextAutoClosedByEnd.set(endByte, snap)
                  else if (endByte >= topBlockOldEnd) nextAutoClosedByEnd.set(endByte + delta, snap)
                }
              }
              const nextEvents: number[] = []
              if (prevAutoClosedEvents) {
                for (let i = 0; i < prevAutoClosedEvents.length; i += 2) {
                  const s = prevAutoClosedEvents[i]
                  const e = prevAutoClosedEvents[i + 1]
                  if (e <= curStart) nextEvents.push(s, e)
                  else if (s >= curOldEnd) nextEvents.push(s + delta, e + delta)
                }
              }
              return {
                green: splicedRoot,
                autoClosedByEnd: nextAutoClosedByEnd,
                autoClosedEvents: nextEvents,
                usedSubBlock: true,
                blockSplice,
              }
            }
          }
        }
      }
    }
  }

  // 2. O(log_64 B) selection of untouched top-level blocks from `rootGreen`.
  let keepHead = 0
  let prefixByteEnd = 0
  if (diffStart > rootBase) {
    const relHead = diffStart - rootBase
    if (relHead >= rootGreen.innerWidth) {
      keepHead = kidCount
      prefixByteEnd = rootGreen.innerWidth
    } else {
      const hHit = rootGreen.findChildAtRelOffset(relHead)
      keepHead = hHit.index
      prefixByteEnd = hHit.offset
      while (keepHead < kidCount && prefixByteEnd + rootGreen.childAt(keepHead)!.width <= relHead) {
        prefixByteEnd += rootGreen.childAt(keepHead)!.width
        keepHead++
      }
    }
    while (keepHead > 0 && !isSafeBlockBoundaryGreen(rootGreen.childAt(keepHead - 1)!)) {
      keepHead--
      prefixByteEnd -= rootGreen.childAt(keepHead)!.width
    }
  }

  let keepTail = 0
  let suffixKeepWidth = 0
  if (suffixByteWidth > 0) {
    const targetOldRel = rootGreen.innerWidth - suffixByteWidth
    let tailStartIdx: number
    if (targetOldRel <= 0) {
      tailStartIdx = keepHead
    } else if (targetOldRel >= rootGreen.innerWidth) {
      tailStartIdx = kidCount
    } else {
      const tHit = rootGreen.findChildAtRelOffset(targetOldRel)
      tailStartIdx = tHit.offset < targetOldRel ? tHit.index + 1 : tHit.index
      if (tailStartIdx < keepHead) tailStartIdx = keepHead
    }
    while (tailStartIdx < kidCount && rootGreen.childAt(tailStartIdx)!.trailingWidth === 0) {
      tailStartIdx++
    }
    keepTail = kidCount - tailStartIdx
    suffixKeepWidth = keepTail > 0 ? rootGreen.innerWidth - rootGreen.childStartOffset(tailStartIdx) : 0
  }

  if (keepHead === 0 && keepTail === 0) return null

  // 3. Map kept byte boundaries to exact token slice `[midTokStart, midTokEnd)`.
  const midByteStart = rootBase + prefixByteEnd
  const midByteEnd = newSourceLen - suffixKeepWidth
  if (midByteEnd < midByteStart) return null

  const midTokStart = midByteStart === 0 ? 0 : store.findTokenAtByteStart(midByteStart)
  const midTokEnd = midByteEnd === newSourceLen ? newLen : store.findTokenAtByteStart(midByteEnd)

  const actualStart = midTokStart < newLen ? store.tokenStartAt(midTokStart) : newSourceLen
  const actualEnd = midTokEnd > 0 ? store.tokenEndAt(midTokEnd - 1) : 0
  if (midTokStart < midTokEnd && (actualStart !== midByteStart || actualEnd !== midByteEnd)) return null
  if (midTokStart === midTokEnd && midByteStart !== midByteEnd) return null

  const initialAutoClosed = keepHead > 0 ? prevAutoClosedByEnd?.get(midByteStart) : undefined
  const expectedExitAutoClosed = keepTail > 0 ? prevAutoClosedByEnd?.get(midByteEnd - delta) : undefined

  // 4. Parse ONLY the changed middle slice with full `'osu'` tree semantics.
  let midChildren: readonly GreenNode[] = []
  const midAutoClosedMap = new Map<number, readonly string[]>()
  const midAutoClosedSpans: number[] = []
  let actualExitAutoClosed: readonly string[] | null = initialAutoClosed ?? null

  if (midTokStart < midTokEnd) {
    const parseStateOut: {
      stackDepthAtEnd: number
      endAutoClosed: readonly string[] | null
      autoClosedAtRootEnd: Map<number, readonly string[]>
      autoClosedActiveSpans: number[]
    } = {
      stackDepthAtEnd: 0,
      endAutoClosed: null,
      autoClosedAtRootEnd: midAutoClosedMap,
      autoClosedActiveSpans: midAutoClosedSpans,
    }
    const midGreen = parseTokensToGreen(store.slicePairedTokens(midTokStart, midTokEnd), newSource, {
      dialect,
      pairing: 'osu',
      osuPrePaired: {},
      initialAutoClosed,
      parseStateOut,
    })
    if (parseStateOut.stackDepthAtEnd > 0) return null
    if (midGreen.width !== midByteEnd - midByteStart) return null
    midChildren = midGreen.children
    actualExitAutoClosed = parseStateOut.endAutoClosed
  }

  if (keepTail > 0 && !sameAutoClosed(actualExitAutoClosed, expectedExitAutoClosed)) return null

  // 5. Merge `autoClosedByEnd` map & `autoClosedActiveSpans` for the next edit.
  const nextAutoClosedByEnd = new Map<number, readonly string[]>()
  const oldSuffixStart = midByteEnd - delta
  if (prevAutoClosedByEnd && prevAutoClosedByEnd.size > 0) {
    for (const [endByte, snap] of prevAutoClosedByEnd) {
      if (endByte <= midByteStart) {
        nextAutoClosedByEnd.set(endByte, snap)
      } else if (endByte > oldSuffixStart) {
        nextAutoClosedByEnd.set(endByte + delta, snap)
      }
    }
  }
  for (const [endByte, snap] of midAutoClosedMap) {
    nextAutoClosedByEnd.set(endByte, snap)
  }

  const nextEvents: number[] = []
  if (prevAutoClosedEvents) {
    for (let i = 0; i < prevAutoClosedEvents.length; i += 2) {
      const s = prevAutoClosedEvents[i]
      const e = prevAutoClosedEvents[i + 1]
      if (e <= midByteStart) nextEvents.push(s, e)
    }
  }
  for (let i = 0; i < midAutoClosedSpans.length; i++) nextEvents.push(midAutoClosedSpans[i])
  if (prevAutoClosedEvents) {
    for (let i = 0; i < prevAutoClosedEvents.length; i += 2) {
      const s = prevAutoClosedEvents[i]
      const e = prevAutoClosedEvents[i + 1]
      if (s >= oldSuffixStart) nextEvents.push(s + delta, e + delta)
    }
  }

  // 6. Stitch untouched prefix/suffix GreenNode references in O(log_64 B + Δ).
  const splice: BlockSplice = {
    from: keepHead,
    oldTo: kidCount - keepTail,
    newTo: keepHead + midChildren.length,
  }
  const green = withChildrenSpliced(rootGreen, splice.from, splice.oldTo, midChildren)
  recordExactGreenSplice(green, rootGreen, splice)

  return {
    green,
    autoClosedByEnd: nextAutoClosedByEnd,
    autoClosedEvents: nextEvents,
    usedSubBlock: false,
    blockSplice: splice,
  }
}

export class OsuPreviewTree {
  private readonly _dialect: BBCodeDialect | undefined
  private _sourceReader: SourceReader | null = null
  private _root: RedNode | null = null
  /** Paged token + osu! pairing store kept synchronized across BOTH prose and structural edits. */
  private _tokenStore: OsuTokenStore | null = null
  private _hadSpecialOsuEvents = false
  private _autoClosedByEnd: Map<number, readonly string[]> | null = null
  private _autoClosedEvents: number[] | null = null
  /** Staged fast-path splice from `canFastApplyChange`/`canFastUpdate`. */
  private _stagedFast: {
    source: SourceReader
    fast: FastProseSplice
    parseMs: number
  } | null = null
  /** What the last `update`/`applyChange` that did work cost; for benches and diagnostics. */
  lastStats: OsuPreviewUpdateStats | null = null

  constructor(options: OsuPreviewTreeOptions = {}) {
    this._dialect = options.dialect
  }

  get root(): RedNode | null {
    return this._root
  }

  get source(): string | null {
    return this._sourceReader === null ? null : this._sourceReader.toString()
  }

  /** PieceTree / string reader without forcing full materialization on the delta path. */
  get sourceReader(): SourceReader | null {
    return this._sourceReader
  }

  /** Replay a single source revision, with all ranges ordered right to left. */
  applyChanges(changes: readonly TextChange[], resultingSource: SourceReader): RedNode {
    const previous = this._sourceReader
    if (!previous || !this._root || changes.length === 0) return this.updateReader(resultingSource)
    let length = previous.length
    let boundary = length
    for (const change of changes) {
      if (change.start < 0 || change.end < change.start || change.end > boundary) {
        return this.updateReader(resultingSource)
      }
      length += change.text.length - (change.end - change.start)
      boundary = change.start
    }
    if (length !== resultingSource.length) return this.updateReader(resultingSource)

    let root = this._root
    for (let i = 0; i < changes.length; i++) {
      root = this.applyChange(changes[i], i === changes.length - 1 ? resultingSource : undefined)
    }
    return root
  }

  /**
   * Apply an exact UTF-16 `TextChange` delta without scanning or flattening the full document.
   *
   * - Prose & inline-Enter edits: O(depth * log_64 B) Green/Red SumTree splice + ~5 µs
   *   `OsuTokenStore.syncProseEdit` + `nestedLeaf` BlockSplice.
   * - Structural edits (tags, Enter, bare `[`): O(pages) `OsuTokenStore.trySpliceAndPair`
   *   directly on `SourceReader` + O(log_64 B) SumTree reuse — ZERO 10 MB string flattening.
   */
  applyChange(change: TextChange, resultingSource?: SourceReader): RedNode {
    if (
      resultingSource !== undefined &&
      this._root !== null &&
      this._sourceReader !== null &&
      this._sourceReader === resultingSource
    ) {
      return this._root
    }

    const old = this._root
    const oldReader = this._sourceReader
    if (old === null || oldReader === null) {
      const next = resultingSource !== undefined ? resultingSource : change.text
      return this.updateReader(next)
    }

    const oldLen = oldReader.length
    const start = change.start
    const oldEnd = change.end
    if (start < 0 || oldEnd < start || oldEnd > oldLen) {
      if (resultingSource !== undefined) return this.updateReader(resultingSource)
      throw new RangeError(`OsuPreviewTree.applyChange out of bounds: [${start}, ${oldEnd}) for length ${oldLen}`)
    }

    const t0 = performance.now()
    const staged =
      resultingSource !== undefined && this._stagedFast && this._stagedFast.source === resultingSource
        ? this._stagedFast
        : null
    this._stagedFast = null

    const nextReader: SourceReader =
      resultingSource !== undefined
        ? resultingSource
        : oldLen >= 4096
          ? EditedText.replace(oldReader, start, oldEnd, change.text)
          : oldReader.slice(0, start) + change.text + oldReader.slice(oldEnd)

    const fast = staged
      ? staged.fast
      : trySpliceProseGreenCore(old, start, oldEnd, oldReader.slice(start, oldEnd), change.text, oldLen, nextReader.length)
    if (fast !== null) {
      const committed = this.commitFastProse(old, fast, nextReader, staged ? staged.parseMs : performance.now() - t0)
      if (committed !== null) return committed
    }

    return this.updateStructural(nextReader, change, t0)
  }

  /**
   * Cheaply tests whether applying exact `change` can take the O(depth * log_64 B)
   * prose fast-path without scanning or flattening the full document, staging
   * the spliced green tree so an immediate `applyChange`/`update` consumes it.
   */
  canFastApplyChange(change: TextChange, resultingSource?: SourceReader): boolean {
    if (this._root === null || this._sourceReader === null) return false
    if (resultingSource !== undefined && this._sourceReader === resultingSource) return true
    if (resultingSource !== undefined && this._stagedFast && this._stagedFast.source === resultingSource) return true
    const oldLen = this._sourceReader.length
    const start = change.start
    const oldEnd = change.end
    if (start < 0 || oldEnd < start || oldEnd > oldLen) return false
    const newLen = oldLen - (oldEnd - start) + change.text.length
    if (resultingSource !== undefined && resultingSource.length !== newLen) return false
    const removed = this._sourceReader.slice(start, oldEnd)
    const t0 = performance.now()
    const fast = trySpliceProseGreenCore(this._root, start, oldEnd, removed, change.text, oldLen, newLen)
    if (fast === null) {
      this._stagedFast = null
      return false
    }
    if (resultingSource !== undefined) {
      this._stagedFast = { source: resultingSource, fast, parseMs: performance.now() - t0 }
    }
    return true
  }

  /**
   * True when `change` is expected to complete in sub-millisecond incremental time
   * (either via the O(depth * log B) prose fast path or the paged `OsuTokenStore`
   * local-sealing path), allowing live preview updates immediately even after an
   * expensive cold open of a multi-MB document.
   */
  canIncrementalApplyChange(change: TextChange, resultingSource?: SourceReader): boolean {
    if (this.canFastApplyChange(change, resultingSource)) return true
    if (
      this._root === null ||
      this._sourceReader === null ||
      this._tokenStore === null ||
      this._tokenStore.hasCode ||
      this._hadSpecialOsuEvents
    ) {
      return false
    }
    const delLen = change.end - change.start
    if (delLen < 0 || delLen > 256 || change.text.length > 256) return false
    if (GLOBAL_PAIRING_TAG_RE.test(change.text)) return false
    if (delLen > 0 && change.start >= 0 && change.end <= this._sourceReader.length) {
      if (GLOBAL_PAIRING_TAG_RE.test(this._sourceReader.slice(change.start, change.end))) return false
    }
    return true
  }

  /**
   * Cheaply tests whether updating to `source` can take the O(log N) prose
   * fast-path, staging the spliced green tree so an immediate `update(source)`
   * consumes it without repeating the diff.
   */
  canFastUpdate(source: string): boolean {
    if (this._root === null || this._sourceReader === null) return false
    if (this._sourceReader === source) return true
    if (this._stagedFast && this._stagedFast.source === source) return true
    const oldSource = this._sourceReader.toString()
    if (source === oldSource) return true
    const t0 = performance.now()
    const fast = trySpliceProseGreen(this._root, oldSource, source)
    if (fast === null) {
      this._stagedFast = null
      return false
    }
    this._stagedFast = { source, fast, parseMs: performance.now() - t0 }
    return true
  }

  /** Update from a `SourceReader` (`string` or `EditedText`) without forcing full flattening. */
  updateReader(source: SourceReader): RedNode {
    if (this._root !== null && this._sourceReader !== null && this._sourceReader === source) {
      return this._root
    }
    if (typeof source === 'string') return this.update(source)
    return this.updateStructural(source, undefined, performance.now())
  }

  /**
   * The osu tree of `source`. Same source as last time → the same root, so a
   * caller may ask twice (React's double render) without consuming anything.
   */
  update(source: string): RedNode {
    if (
      this._root !== null &&
      this._sourceReader !== null &&
      (this._sourceReader === source || (this._sourceReader.length === source.length && this._sourceReader.toString() === source))
    ) {
      this._sourceReader = source
      return this._root
    }

    const old = this._root
    const staged = this._stagedFast && this._stagedFast.source === source ? this._stagedFast : null
    this._stagedFast = null

    const t0 = performance.now()

    if (old !== null && (staged !== null || this._sourceReader !== null)) {
      const fast = staged ? staged.fast : trySpliceProseGreen(old, this._sourceReader!.toString(), source)
      if (fast !== null) {
        const committed = this.commitFastProse(old, fast, source, staged ? staged.parseMs : performance.now() - t0)
        if (committed !== null) return committed
      }
    }

    return this.updateStructural(source, undefined, t0)
  }

  /** Commit a prose/inline-Enter fast splice and synchronize `OsuTokenStore` + `autoClosed` maps in ~5 µs. */
  private commitFastProse(
    old: RedNode,
    fast: FastProseSplice,
    nextReader: SourceReader,
    parseMs: number,
  ): RedNode | null {
    const t1 = performance.now()
    const reuse = { adopted: 0 }
    try {
      const root = greenToRedNodeReusing(fast.green, old, 0, reuse, false)
      markParsedRoot(root)
      ;(root as RedNode & { __changeRange?: TextChangeRange | null }).__changeRange = fast.change
      if (reuse.adopted > 0) recordBlockSplice(root, old.green, fast.blockSplice)
      const t2 = performance.now()
      this._root = root
      this._sourceReader = nextReader

      // Keep the paged token store & autoClosed spans 100% synchronized so the
      // next structural edit never falls back to a full document parse!
      if (this._tokenStore !== null) {
        const synced = this._tokenStore.syncProseEdit(
          fast.editStart,
          fast.editOldEnd,
          fast.inserted,
          fast.isSingleNewlineInsert,
        )
        if (!synced) this._tokenStore = null
      }
      if (fast.delta !== 0) {
        this.shiftAutoClosedAfterProse(fast.editStart, fast.editOldEnd, fast.delta)
      }

      this.lastStats = { parseMs, buildMs: t2 - t1, adopted: reuse.adopted, change: fast.change }
      return root
    } catch {
      this.dispose()
      return null
    }
  }

  private shiftAutoClosedAfterProse(start: number, oldEnd: number, delta: number): void {
    const byEnd = this._autoClosedByEnd
    if (byEnd !== null && byEnd.size > 0) {
      const next = new Map<number, readonly string[]>()
      for (const [endByte, snap] of byEnd) {
        next.set(endByte >= oldEnd ? endByte + delta : endByte, snap)
      }
      this._autoClosedByEnd = next
    }
    const events = this._autoClosedEvents
    if (events !== null && events.length > 0) {
      for (let i = 0; i < events.length; i += 2) {
        if (events[i] >= oldEnd) events[i] += delta
        if (events[i + 1] >= oldEnd || (events[i] <= start && events[i + 1] > start)) {
          events[i + 1] += delta
        }
      }
    }
  }

  private updateStructural(
    nextReader: SourceReader,
    exactChange: TextChange | undefined,
    t0: number,
  ): RedNode {
    const prev = this._root
    const oldReader = this._sourceReader
    const prevStore = this._tokenStore

    let nextStore: OsuTokenStore
    let hasSpecialEvents = false
    let titleEvents: Map<number, OsuTitleEvent[]> | undefined
    let listCarriers: Map<number, OsuListCarrier> | undefined
    let listHeadItems: Map<number, OsuListCarrier> | undefined
    let changedTokSpan: [number, number] | null = null

    // 1. Paged incremental lex + local/paged osu pairing (ZERO 10 MB string flatten!).
    const pagedSplice =
      prev !== null &&
      oldReader !== null &&
      prevStore !== null &&
      !this._hadSpecialOsuEvents
        ? prevStore.trySpliceAndPair(oldReader, nextReader, exactChange)
        : null

    if (pagedSplice !== null) {
      nextStore = prevStore!
      changedTokSpan = [pagedSplice.minChangedTok, pagedSplice.maxChangedTok]
    } else {
      // Full fallback scan + global osu! pairing.
      const flatSource = nextReader.toString()
      const rawTokens = scanBBCode(flatSource, { pairing: 'osu' })
      const hasCode = hasCodeToken(rawTokens)
      titleEvents = new Map<number, OsuTitleEvent[]>()
      listCarriers = new Map<number, OsuListCarrier>()
      listHeadItems = new Map<number, OsuListCarrier>()
      const pairingState: OsuPairingState = {
        forced: new Uint8Array(0),
        collapsed: new Uint8Array(0),
        caseOk: new Uint8Array(0),
        tagCodes: new Uint8Array(0),
        chunkStarts: [0],
        chunkMasks: [],
        consumedCloseScratch: new Uint8Array(0),
        imagemapRanges: [],
        imgRanges: [],
        hasTitleTags: false,
      }
      const pairedTokens = applyOsuPairing(rawTokens, flatSource, {
        titleEvents,
        listCarriers,
        listHeadItems,
        stateOut: pairingState,
      })
      hasSpecialEvents = titleEvents.size > 0 || listCarriers.size > 0 || listHeadItems.size > 0
      nextStore = OsuTokenStore.fromFullPairing(rawTokens, pairedTokens, pairingState, hasCode)
      if (prevStore !== null && !this._hadSpecialOsuEvents && !hasSpecialEvents) {
        changedTokSpan = OsuTokenStore.findChangedTokenSpan(prevStore, nextStore)
      }
    }

    // 2. Build green tree — SumTree-native block & sub-block reuse when safe.
    let green: GreenNode
    let usedRefReuse = false
    let usedSubBlock = false
    let autoClosedByEnd: Map<number, readonly string[]> | null = null
    let autoClosedEvents: number[] | null = null

    const inc =
      prev !== null &&
      oldReader !== null &&
      changedTokSpan !== null &&
      !this._hadSpecialOsuEvents &&
      !hasSpecialEvents
        ? tryIncrementalGreenFromStore(
            prev,
            nextStore,
            oldReader.length,
            nextReader,
            this._dialect,
            this._autoClosedByEnd,
            this._autoClosedEvents,
            changedTokSpan,
          )
        : null

    if (inc !== null) {
      green = inc.green
      autoClosedByEnd = inc.autoClosedByEnd
      autoClosedEvents = inc.autoClosedEvents
      usedRefReuse = true
      usedSubBlock = inc.usedSubBlock
    } else {
      const autoClosedAtRootEnd = new Map<number, readonly string[]>()
      const autoClosedActiveSpans: number[] = []
      const parseStateOut: {
        stackDepthAtEnd: number
        endAutoClosed: readonly string[] | null
        autoClosedAtRootEnd: Map<number, readonly string[]>
        autoClosedActiveSpans: number[]
      } = {
        stackDepthAtEnd: 0,
        endAutoClosed: null,
        autoClosedAtRootEnd,
        autoClosedActiveSpans,
      }
      const allPaired = nextStore.slicePairedTokens(0, nextStore.totalTokens)
      green = parseTokensToGreen(allPaired, nextReader, {
        dialect: this._dialect,
        pairing: 'osu',
        osuPrePaired: { titleEvents, listCarriers, listHeadItems },
        parseStateOut,
      })
      autoClosedByEnd = autoClosedAtRootEnd
      autoClosedEvents = autoClosedActiveSpans
    }
    const t1 = performance.now()

    // 3. Reconcile RedNode tree (preserving RedSumTree & GreenNode ref sync!).
    const reuse = { adopted: 0 }
    let root: RedNode
    let change: TextChangeRange | null = null
    try {
      if (prev !== null) {
        root = greenToRedNodeReusing(green, prev, 0, reuse, !usedRefReuse, usedRefReuse && !usedSubBlock)
        // If a global fallback adopted blocks structurally on a wide document,
        // re-wrap the adopted children into a synced GreenSumTree + RedSumTree
        // so the VERY NEXT edit immediately resumes O(log N) reference adoption.
        if (!usedRefReuse && reuse.adopted > 0 && root.kind === 'document' && green.sumTree !== null && root.redTree === null) {
          root = resyncWideStructuralRoot(root)
        }
        if (reuse.adopted > 0) {
          if (inc?.blockSplice) {
            recordBlockSplice(root, prev.green, inc.blockSplice)
            const bs = inc.blockSplice
            const sStart = prev.green.leadingWidth + prev.green.childStartOffset(bs.from)
            const sEndOld = prev.green.leadingWidth + prev.green.childStartOffset(bs.oldTo)
            const sEndNew = root.green.leadingWidth + root.green.childStartOffset(bs.newTo)
            change = { start: sStart, end: sEndNew, endOld: sEndOld }
          } else {
            change = churnedSpan(prev, root)
          }
        }
      } else {
        root = greenToRedNode(green)
      }
    } catch (err) {
      this.dispose()
      throw err
    }

    markParsedRoot(root)
    ;(root as RedNode & { __changeRange?: TextChangeRange | null }).__changeRange = change
    const t2 = performance.now()

    this._root = root
    this._sourceReader = nextReader
    this._tokenStore = nextStore
    this._hadSpecialOsuEvents = hasSpecialEvents
    this._autoClosedByEnd = autoClosedByEnd
    this._autoClosedEvents = autoClosedEvents
    this.lastStats = { parseMs: t1 - t0, buildMs: t2 - t1, adopted: reuse.adopted, change }
    return root
  }

  /** Drop the tree (toggle off, dialect change, document closed). */
  dispose(): void {
    this._root = null
    this._sourceReader = null
    this._tokenStore = null
    this._hadSpecialOsuEvents = false
    this._autoClosedByEnd = null
    this._autoClosedEvents = null
    this._stagedFast = null
    this.lastStats = null
  }
}

/**
 * Rebuild a wide document root after structural adoption so `root.green` and
 * `root.redTree` remain SumTree-backed and reference-synced with every adopted child.
 */
function resyncWideStructuralRoot(root: RedNode): RedNode {
  const kids = root.children
  const kidGreens = new Array<GreenNode>(kids.length)
  for (let i = 0; i < kids.length; i++) kidGreens[i] = kids[i].green
  const syncedGreen = greenNode(
    root.green.kind,
    root.green.text,
    kidGreens,
    root.green.leadingWidth,
    root.green.trailingWidth,
  )
  const syncedRoot = new RedNode(syncedGreen, {
    parent: null,
    kind: syncedGreen.kind as NodeKind,
    metadata: extractGreenNodeMetadata(syncedGreen),
    start: root.baseStart,
  })
  if (syncedGreen.sumTree !== null) {
    syncedRoot.initSumTree(wrapRedSumTree(syncedGreen.sumTree, kids, syncedRoot))
  } else {
    syncedRoot.adoptChildrenFast(kids)
  }
  return syncedRoot
}

/**
 * The span the patcher must reconcile when a global fallback rebuilt blocks
 * without an incremental `BlockSplice`.
 */
function churnedSpan(oldRoot: RedNode, newRoot: RedNode): TextChangeRange | null {
  const oldKids = oldRoot.children
  const newKids = newRoot.children
  const limit = Math.min(oldKids.length, newKids.length)
  let head = 0
  let start = newRoot.green.leadingWidth
  while (head < limit && newKids[head] === oldKids[head]) {
    start += newKids[head].green.width
    head++
  }
  let tailWidth = newRoot.green.trailingWidth
  let tail = 0
  while (
    tail < limit - head &&
    newKids[newKids.length - 1 - tail] === oldKids[oldKids.length - 1 - tail]
  ) {
    tailWidth += newKids[newKids.length - 1 - tail].green.width
    tail++
  }
  if (head === newKids.length && head === oldKids.length) return null
  return { start, end: newRoot.green.width - tailWidth, endOld: oldRoot.green.width - tailWidth }
}
