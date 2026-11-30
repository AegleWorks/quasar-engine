import { createBBCodeScanner } from '../Lexer/BBCodeLexer'
import type { SourceReader } from '../Source/EditedText'
import { GreenNode, greenLeaf } from '../Syntax/GreenNode'
import { withChildrenSpliced } from '../Syntax/greenEdit'
import { copyFrame } from '../BBCode/FrameCheckpoints'
import type { BracketDepthIndex } from './BracketIndex'
import type { TextChange } from './ChangeTracker'

const MAX_LOOKAROUND = 256
const NON_BRACKET_TEXT = /[^\[\]A-Za-z0-9_*-]/
const COMPLETE_TAG = /\[[A-Za-z0-9_*-]+\]/
const NON_NAME_TEXT = /[^A-Za-z0-9_*-]/
const bracketParagraphs = new WeakSet<GreenNode>()

/**
 * In this subset a '[' is either a literal run boundary or starts a simple
 * tag. With no slash, whitespace or attributes, a tag cannot consume across
 * the next '['. The lexer can still distinguish balanced and dangling text.
 */
export function rememberBracketParagraph(root: GreenNode, source: string): void {
  const paragraph = root.childCount === 1 ? root.childAt(0) : undefined
  if (root.kind === 'document' && paragraph?.kind === 'paragraph' && paragraph.childCount >= 256 &&
    !NON_BRACKET_TEXT.test(source) && !COMPLETE_TAG.test(source)) bracketParagraphs.add(root)
}

export function isBracketParagraph(root: GreenNode): boolean {
  return bracketParagraphs.has(root)
}

export function bracketParagraphWindow(change: TextChange, removed: string, source: SourceReader) {
  if (change.text.length + removed.length >= MAX_LOOKAROUND ||
    NON_NAME_TEXT.test(change.text) || NON_NAME_TEXT.test(removed)) return
  const left = Math.max(0, change.start - MAX_LOOKAROUND)
  const insertedEnd = change.start + change.text.length
  const right = Math.min(source.length, insertedEnd + MAX_LOOKAROUND)
  const probe = source.slice(left, right)
  const prior = change.start > left ? probe.lastIndexOf('[', change.start - left - 1) : -1
  const next = probe.indexOf('[', insertedEnd - left)
  if ((prior === -1 && left !== 0) || (next === -1 && right !== source.length)) return

  const from = Math.max(prior, 0)
  const to = next === -1 ? probe.length : next
  const text = probe.slice(from, next === -1 ? to : to + 1)
  const width = to - from
  if (!width) return
  return { start: left + from, end: left + to, text, width }
}

function seam(node: GreenNode, offset: number): number | undefined {
  if (offset === 0) return 0
  const hit = node.findChildAtRelOffset(offset)
  const child = node.childAt(hit.index)
  if (child && hit.offset + child.width === offset) return hit.index + 1
}

/** Restart at an unchanged lexical seam, using the actual suffix for pairing. */
export function spliceBracketParagraph(
  root: GreenNode, change: TextChange, source: SourceReader, brackets: BracketDepthIndex,
  window: NonNullable<ReturnType<typeof bracketParagraphWindow>>,
  parseUnknownTag: (text: string) => GreenNode,
) {
  const paragraph = root.childAt(0)!
  const delta = source.length - root.width
  const from = seam(paragraph, window.start)
  const oldTo = seam(paragraph, window.end - delta)
  if (from === undefined || oldTo === undefined || from >= oldTo) return
  const scanner = createBBCodeScanner(window.text, {
    matchingBracket: at => {
      const close = brackets.matchingClose(source, window.start + at)
      return close === -1 ? -1 : Math.min(close - window.start, window.text.length)
    },
  })
  const replacement: GreenNode[] = []
  for (let token = scanner.next(); token && token.start < window.width; token = scanner.next()) {
    if (token.end > window.width) return
    if (token.kind === 'text') replacement.push(greenLeaf('text', token.value))
    else if (token.kind === 'open') {
      const literal = parseUnknownTag(window.text.slice(token.start, token.end))
      if (literal.kind !== 'text') return
      replacement.push(literal)
    } else return
  }

  // Keep siblings inside the wider scan whose text and position survived.
  let start = window.start
  let end = window.end
  let first = from
  let last = oldTo
  let newFirst = 0
  let newLast = replacement.length
  while (first < last && newFirst < newLast) {
    const before = paragraph.childAt(first)!
    if (start + before.width > change.start || before.text !== replacement[newFirst].text) break
    start += before.width
    first++
    newFirst++
  }
  while (last > first && newLast > newFirst) {
    const before = paragraph.childAt(last - 1)!
    if (end - before.width < change.start + change.text.length || before.text !== replacement[newLast - 1].text) break
    end -= before.width
    last--
    newLast--
  }
  const children = { from: first, oldTo: last, newTo: first + newLast - newFirst, projectRed: true }
  const next = withChildrenSpliced(paragraph, first, last, replacement.slice(newFirst, newLast))
  const green = withChildrenSpliced(root, 0, 1, [next])
  bracketParagraphs.add(green)
  copyFrame(paragraph, next, window.start, window.end - delta, delta)
  copyFrame(root, green, window.start, window.end - delta, delta)
  return { green, blockSplice: { from: 0, oldTo: 1, newTo: 1, children, textChildren: true }, window: { start, end } }
}
