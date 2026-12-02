import { blockBoundaryKind } from '../BBCode/BlockBoundaries'
import { copyFrame, frameIndex, isNeutralTag, rememberDeferredFrameSpine, rememberFrame, rememberFrameIndex, type FrameResume } from '../BBCode/FrameCheckpoints'
import { breaksParagraph, MAX_NESTING_DEPTH } from '../BBCode/Parser'
import type { SourceReader } from '../Source/EditedText'
import { GreenNode, GREEN_FLAG_HAS_CROSSING, greenLeaf, isLandmarkKind } from '../Syntax/GreenNode'
import { isCountedBlockKind } from '../Syntax/blockKinds'
import { spliceGreen, withChildrenSpliced, type SpineStep } from '../Syntax/greenEdit'
import { recordExactGreenSplice, type BlockSplice } from './BlockSplice'
import type { TextChange } from './ChangeTracker'
import type { ReparseParseOptions, SourceSpan } from './IncrementalParser'

const MAX_WINDOW = 4096
const LEXICAL_DELIMITERS = /[\[\]\r\n]/
const BREAK = /[\r\n]/

interface FrameWindow {
  readonly node: GreenNode
  readonly innerStart: number
  readonly spine: readonly SpineStep[]
  readonly tags: readonly string[]
  readonly unary?: { originalWidth: number }
}

const hotFrames = new WeakMap<GreenNode, FrameWindow>()
const quoteCloseRuns = new WeakMap<GreenNode, number>()
const QUOTE_OPEN = '[quote]'
const QUOTE_CLOSE = '[/quote]'
const QUOTE_PREFIX = QUOTE_OPEN.repeat(MAX_NESTING_DEPTH)

/** Certify a homogeneous closing suffix once, during a full initial parse. */
export function rememberQuoteCloseRun(root: GreenNode, source: string): void {
  if (!source.startsWith(QUOTE_PREFIX) || !source.endsWith(QUOTE_CLOSE)) return
  let start = source.length
  do { start -= QUOTE_CLOSE.length } while (source.endsWith(QUOTE_CLOSE, start))
  quoteCloseRuns.set(root, start)
}
type ParseFragment = (text: string, options: ReparseParseOptions) => GreenNode
type FrameEdit = { green: GreenNode; window: SourceSpan; blockSplice: BlockSplice }
type ChildSplice = Pick<BlockSplice, 'from' | 'oldTo' | 'newTo'>

function findFrame(root: GreenNode, change: TextChange): FrameWindow | undefined {
  const cached = hotFrames.get(root)
  if (cached && change.start >= cached.innerStart && change.end <= cached.innerStart + cached.node.innerWidth) return cached
  const spine: SpineStep[] = []
  const tags: string[] = []
  let node = root
  let start = 0
  let candidate: { node: GreenNode; innerStart: number; depth: number; frames: number } | undefined
  while (node.childCount) {
    const frame = frameIndex(node)
    if (node.leadingWidth) {
      if (!frame?.tag || frame.tag === 'code') break
      tags.push(frame.tag)
    }
    const innerStart = start + node.leadingWidth
    const innerEnd = innerStart + node.innerWidth
    if (change.start < innerStart || change.end > innerEnd) break
    if (frame?.points) candidate = { node, innerStart, depth: spine.length, frames: tags.length }
    const hit = node.findChildAtRelOffset(change.start - innerStart)
    let index = hit.index
    let child = node.childAt(index)
    let childStart = innerStart + hit.offset
    if (child && change.start === childStart + child.width) {
      childStart += child.width
      child = node.childAt(++index)
    }
    if (!child || change.end > childStart + child.width) break
    spine.push({ node, index })
    node = child
    start = childStart
  }
  if (!candidate) return
  spine.length = candidate.depth
  tags.length = candidate.frames
  return {
    node: candidate.node, innerStart: candidate.innerStart, spine, tags,
    unary: spine.length > 0 && spine.every(step => step.node.childCount === 1)
      ? { originalWidth: candidate.node.width } : undefined,
  }
}

/** Restart from a complete child boundary of an already open parser frame. */
export function restartFrameEdit(
  root: GreenNode, change: TextChange, source: SourceReader, removed: string,
  parse: ParseFragment,
): FrameEdit | undefined {
  if (!frameIndex(root) || source.length < 8192 || change.text.length + removed.length >= 512 ||
    LEXICAL_DELIMITERS.test(change.text) || LEXICAL_DELIMITERS.test(removed)) return
  const window = findFrame(root, change)
  if (!window) return
  const delta = change.text.length - removed.length
  const neutral = spliceNeutralTag(window, change, delta, source, parse)
  const quoteTail = change.start >= QUOTE_PREFIX.length ? quoteCloseRuns.get(root) : undefined
  const retainTail = (edited: FrameEdit): FrameEdit => {
    if (quoteTail !== undefined) quoteCloseRuns.set(edited.green, Math.max(quoteTail + delta, edited.window.end))
    return edited
  }
  if (neutral) return retainTail(neutral)

  const { node: parent, innerStart, spine, tags } = window
  const depth = spine.length
  const points = frameIndex(parent)!.points!
  const left = points.at(points.after(change.start - innerStart - 1) - 1)
  if (!left) return
  const from = seamIndex(parent, left.offset)
  if (from === undefined) return
  const windowStart = innerStart + left.offset
  const rightIndex = points.after(change.end - innerStart)
  for (let i = rightIndex; i < Math.min(rightIndex + 3, points.count); i++) {
    const right = points.at(i)!
    const oldTo = seamIndex(parent, right.offset)
    const oldEnd = innerStart + right.offset
    const end = oldEnd + delta
    if (end - windowStart > MAX_WINDOW) break
    if (oldTo === undefined || (BREAK.test(source.charAt(end - 1)) && BREAK.test(source.charAt(end)))) continue
    const captureOverflow = quoteTail !== undefined && oldEnd >= quoteTail && end >= change.start + change.text.length &&
      window.unary !== undefined && tags.length === MAX_NESTING_DEPTH && tags.every(tag => tag === 'quote')
    const resume: FrameResume = { tags, start: left, end: right, points: [], matched: false, captureOverflow }
    const fragment = parse(source.slice(windowStart, end), { normalizeParagraphs: depth === 0, frameResume: resume })
    if (fragment.kind !== 'document' || fragment.width !== end - windowStart ||
      (parent.kind === 'paragraph' && fragment.children.some(child => breaksParagraph(child.kind)))) continue
    if (!resume.matched) {
      if (!captureOverflow || !resume.outgoingOverflow) continue
      const shifted = spliceQuoteCloseRun(window, fragment, { from, oldTo, leftIndex: points.after(left.offset), end, oldEnd },
        source, resume, change)
      if (shifted) {
        quoteCloseRuns.set(shifted.green, Math.max(quoteTail + delta, end))
        return shifted
      }
      continue
    }

    const { replacement, ...direct } = trimUnchangedChildren(parent, fragment, from, oldTo, windowStart, oldEnd, change)
    const updated = withChildrenSpliced(parent, direct.from, direct.oldTo, replacement)
    recordExactGreenSplice(updated, parent, direct)
    copyFrame(parent, updated, left.offset, right.offset, delta, resume.points)
    return retainTail(finishFrameEdit(window, updated, direct, delta, { start: windowStart, end }))
  }
}

/**
 * A suffix of identical quote closers subtracts the overflow first, then
 * closes the frames innermost first. Count that transition without scanning
 * or reconstructing the thousands of closers that remain literal text.
 */
function spliceQuoteCloseRun(
  window: FrameWindow, fragment: GreenNode,
  cut: { from: number; oldTo: number; leftIndex: number; end: number; oldEnd: number },
  source: SourceReader, resume: FrameResume, change: TextChange,
): FrameEdit | undefined {
  const { node, innerStart, spine } = window
  const tails = [resume.end.overflow, resume.outgoingOverflow!]
  if (node.kind !== 'quote' || spine.length !== resume.tags.length || resume.end.autoClosed?.includes('quote') ||
    tails.some(entries => entries.length > 1 || (entries.length === 1 && entries[0][0] !== 'quote'))) return
  const closes = (source.length - cut.end) / QUOTE_CLOSE.length
  if (!Number.isInteger(closes) || closes < 0) return
  const oldLiteral = Math.min(closes, tails[0][0]?.[1] ?? 0)
  const newLiteral = Math.min(closes, tails[1][0]?.[1] ?? 0)
  const frameCount = resume.tags.length
  const closed = closes - newLiteral
  const difference = newLiteral - oldLiteral
  if (closed > frameCount || closes - oldLiteral > frameCount || Math.abs(difference) > 16 ||
    cut.oldEnd + oldLiteral * QUOTE_CLOSE.length !== innerStart + node.innerWidth) return

  const { replacement, ...direct } = trimUnchangedChildren(node, fragment, cut.from, cut.oldTo,
    innerStart + resume.start.offset, cut.oldEnd, change)
  let body = withChildrenSpliced(node, direct.from, direct.oldTo, replacement)
  if (difference > 0) {
    const closers = Array.from({ length: difference }, () => greenLeaf('text', QUOTE_CLOSE))
    body = withChildrenSpliced(body, body.childCount, body.childCount, closers)
  } else if (difference < 0) {
    body = withChildrenSpliced(body, body.childCount + difference, body.childCount, [])
  }
  const trailing = closed > 0 ? QUOTE_CLOSE.length : 0
  body = body.sumTree
    ? GreenNode.fromSumTree(body.kind, body.text, body.sumTree, body.leadingWidth, trailing)
    : new GreenNode(body.kind, body.text, [...body.children], body.leadingWidth, trailing, body.innerWidth, true, null, null, body.blockCount - isCountedBlockKind(body.kind))
  if (difference === 0) recordExactGreenSplice(body, node, direct)

  // Overflow differs after the splice. Retain proven checkpoints through
  // the outgoing boundary. A later edit beyond it uses the ordinary parser.
  const points = frameIndex(node)!.points!
  const start = resume.start.offset
  const fresh = resume.points.filter(point => point.offset > 0 && start + point.offset < cut.end - innerStart)
    .map(point => ({ ...point, offset: start + point.offset }))
  fresh.push({ ...resume.end, offset: cut.end - innerStart, overflow: resume.outgoingOverflow! })
  rememberFrameIndex(body, 'quote', points.replace(cut.leftIndex, points.count, fresh, 0))

  const project = (at: number): GreenNode => {
    if (at === spine.length) return body
    const original = spine[at].node
    const nested = spine.length - at - 1
    const childWidth = body.width + nested * QUOTE_OPEN.length +
      Math.min(nested, Math.max(0, closed - 1)) * QUOTE_CLOSE.length
    const childBlockCount = body.blockCount + nested
    const childNodeCount = body.nodeCount + nested
    const childLandmarkCount = body.landmarkCount + nested
    const childFlags = body.syntaxFlags | (closed > 0 && nested > 0 ? GREEN_FLAG_HAS_CROSSING : 0)
    const trailing = at !== 0 && nested + 1 < closed ? QUOTE_CLOSE.length : 0
    const childBk = blockBoundaryKind(at + 1 < spine.length ? spine[at + 1].node.kind : body.kind)
    let items: GreenNode[] | undefined
    const projected = GreenNode.fromSumTree(original.kind, original.text, {
      height: 0, count: 1, width: childWidth, lineBreaks: -1,
      blockCount: childBlockCount, nodeCount: childNodeCount, landmarkCount: childLandmarkCount, directColors: 0, syntaxFlags: childFlags,
      firstBoundary: childBk, lastBoundary: childBk, boundaries: 0,
      get items() { return items ??= [project(at + 1)] },
    }, original.leadingWidth, trailing, (original.syntaxFlags & ~GREEN_FLAG_HAS_CROSSING) | (trailing > 0 && nested > 0 ? GREEN_FLAG_HAS_CROSSING : 0))
    rememberFrame(projected, at === 0 ? '' : 'quote')
    rememberDeferredFrameSpine(projected)
    return projected
  }
  const green = project(0)
  if (green.width !== source.length) return
  return { green, window: { start: innerStart + start, end: source.length }, blockSplice: { from: 0, oldTo: 1, newTo: 1 } }
}

function spliceNeutralTag(
  window: FrameWindow, change: TextChange, delta: number, source: SourceReader, parse: ParseFragment,
): FrameEdit | undefined {
  const local: SpineStep[] = []
  let node = window.node
  let offset = window.innerStart - node.leadingWidth
  while (node.childCount) {
    const start = offset + node.leadingWidth
    const relative = change.start - start
    if (relative < 0 || relative >= node.innerWidth) return
    const hit = node.findChildAtRelOffset(relative)
    const child = node.childAt(hit.index)
    if (!child || change.end > start + hit.offset + child.width) return
    local.push({ node, index: hit.index })
    node = child
    offset = start + hit.offset
  }
  if (!local.length || !isNeutralTag(node) || change.start <= offset || change.end >= offset + node.width) return
  const end = offset + node.width + delta
  const next = parse(source.slice(offset, end), { normalizeParagraphs: false, neutralTag: true })
  if (!isNeutralTag(next)) return
  const updated = spliceGreen(local, next, (old, current, index) => recordFrameChild(old, current, index, delta))
  const from = local[0].index
  return finishFrameEdit(window, updated, { from, oldTo: from + 1, newTo: from + 1 }, delta, { start: offset, end })
}

function recordFrameChild(previous: GreenNode, next: GreenNode, index: number, delta: number): void {
  recordExactGreenSplice(next, previous, { from: index, oldTo: index + 1, newTo: index + 1 })
  copyFrame(previous, next, previous.childStartOffset(index), previous.childStartOffset(index + 1), delta)
}

function finishFrameEdit(window: FrameWindow, updated: GreenNode, direct: ChildSplice, delta: number, span: SourceSpan): FrameEdit {
  const { spine, unary, node: parent } = window
  const project = unary && direct.oldTo - direct.from < parent.childCount
  const green = project ? projectUnarySpine(spine, updated, unary.originalWidth, parent.blockCount, parent.nodeCount, parent.landmarkCount)
    : spliceGreen(spine, updated, (old, next, index) => recordFrameChild(old, next, index, delta))
  if (project) hotFrames.set(green, { ...window, node: updated })
  const top = spine[0]?.index
  const blockSplice = top === undefined ? direct : {
    from: top,
    oldTo: top + 1,
    newTo: top + 1,
    children: spine.length === 1
      ? direct
      : { from: spine[1].index, oldTo: spine[1].index + 1, newTo: spine[1].index + 1 },
  }
  return { green, blockSplice, window: span }
}

/** A single-child chain can supply its new widths without building any child wrappers. */
function projectUnarySpine(
  spine: readonly SpineStep[],
  body: GreenNode,
  originalWidth: number,
  originalBodyBlocks: number,
  originalBodyNodes: number,
  originalBodyLandmarks: number,
): GreenNode {
  const delta = body.width - originalWidth
  const blockDelta = body.blockCount - originalBodyBlocks
  const nodeDelta = body.nodeCount - originalBodyNodes
  const landmarkDelta = body.landmarkCount - originalBodyLandmarks
  const at = (index: number): GreenNode => {
    if (index === spine.length) return body
    const original = spine[index].node
    const child = index + 1 < spine.length ? spine[index + 1].node : body
    const lineBreaks = child.kind === 'spacing' || child.kind === 'empty_line' ? 1
      : child.kind === 'paragraph' || child.kind === 'text' ? 0 : -1
    const innerBlocks = Math.max(0, (original.blockCount - isCountedBlockKind(original.kind)) + blockDelta)
    const innerNodes = Math.max(1, (original.nodeCount - 1) + nodeDelta)
    const innerLandmarks = Math.max(0, (original.landmarkCount - isLandmarkKind(original.kind)) + landmarkDelta)
    const childFlags = original.syntaxFlags | body.syntaxFlags
    const childBk = blockBoundaryKind(child.kind)
    let items: GreenNode[] | undefined
    const projected = GreenNode.fromSumTree(original.kind, original.text, {
      height: 0, count: 1, width: original.innerWidth + delta, lineBreaks,
      blockCount: innerBlocks, nodeCount: innerNodes, landmarkCount: innerLandmarks, directColors: child.kind === 'color' ? 1 : 0, syntaxFlags: childFlags,
      firstBoundary: childBk, lastBoundary: childBk, boundaries: 0,
      get items() { return items ??= [at(index + 1)] },
    }, original.leadingWidth, original.trailingWidth, original.syntaxFlags)
    copyFrame(original, projected, 0, original.innerWidth, delta)
    rememberDeferredFrameSpine(projected)
    return projected
  }
  return at(0)
}

function sameSyntax(a: GreenNode, b: GreenNode, keepCheckpoints: boolean): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.text !== b.text || a.width !== b.width || a.leadingWidth !== b.leadingWidth ||
    a.trailingWidth !== b.trailingWidth || a.childCount !== b.childCount) return false
  if (!keepCheckpoints && frameIndex(a)?.points) return false
  for (let i = 0; i < a.childCount; i++) if (!sameSyntax(a.childAt(i)!, b.childAt(i)!, keepCheckpoints)) return false
  return true
}

function trimUnchangedChildren(
  parent: GreenNode, fragment: GreenNode, from: number, to: number,
  offset: number, end: number, change: TextChange,
) {
  let first = 0
  let last = fragment.childCount
  while (from < to && first < last) {
    const old = parent.childAt(from)!
    if (offset + old.width > change.start || !sameSyntax(old, fragment.childAt(first)!, true)) break
    offset += old.width
    from++
    first++
  }
  while (from < to && first < last) {
    const old = parent.childAt(to - 1)!
    // The state can temporarily differ before it converges at the outgoing
    // checkpoint, even across a child whose visible syntax did not change.
    if (end - old.width < change.end || !sameSyntax(old, fragment.childAt(last - 1)!, false)) break
    end -= old.width
    to--
    last--
  }
  return { from, oldTo: to, newTo: from + last - first, replacement: fragment.sliceChildren(first, last) }
}

function seamIndex(parent: GreenNode, offset: number): number | undefined {
  if (offset === 0) return 0
  const hit = parent.findChildAtRelOffset(offset)
  const previous = parent.childAt(hit.index)
  if (previous && hit.offset + previous.width === offset) return hit.index + 1
}
