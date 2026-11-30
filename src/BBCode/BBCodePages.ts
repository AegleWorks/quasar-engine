import { GreenNode, greenLeaf } from '../Syntax/GreenNode'
import { SUM_TREE_THRESHOLD, type GreenSumNode } from '../Syntax/ChildSumTree'
import { isPlainDocument, literalLineMask, rememberLiteralLineMask, rememberPlainDocument } from '../Syntax/PlainBlocks'
import { createBBCodeScanner } from '../Lexer/BBCodeLexer'
import { parseTokensToGreen, type RootParseCheckpoint } from './Parser'
import type { BBCodeDialect } from './BBCodeToGreenNode'
import { blockBoundaryKind, closesBlockBoundary, rememberBlockBoundaries } from './BlockBoundaries'
import { frameIndex, rememberDeferredFrame, rememberFrame, type FrameCheckpoint } from './FrameCheckpoints'

// Bump when the on-disk format or the parser's Green syntax changes. The BBCode
// source is always authoritative; these records are a regenerable cache.
const PAGE_FORMAT = 5
const FANOUT = 64
const LINES_PER_MARK = 64
// Height, UTF-16 width, node and line counts, child/page range, absolute leaf
// start, visual boundary count, and the boundary kinds at the two ends.
const STRIDE = 9
export const MIN_PAGED_SOURCE = 8192

export interface BBCodePages {
  readonly format: number
  readonly source: string
  readonly dialect: string
  readonly directory: Uint32Array
  readonly words: Uint32Array
  readonly checkpoints: Uint32Array
  readonly lineStarts: Uint32Array
  /** Fill literal words on demand when the store has only hydrated some packs. */
  readonly ensureWords?: (from: number, to: number) => void
  readonly mixed?: {
    readonly pages: readonly string[]
    readonly nodeCount: number
    readonly plain: boolean
    readonly autoClosed: readonly (readonly string[] | null)[]
    readonly branches: readonly Uint32Array[]
    readonly rootPoints: readonly FrameCheckpoint[]
    readonly readRootPoints?: () => readonly FrameCheckpoint[] | undefined
    /** Resolves a page if a local store has only hydrated the visible packs. */
    readonly readPage?: (index: number) => string
  }
}

const pagedRoots = new WeakSet<GreenNode>()
export function isPagedBBCode(root: GreenNode): boolean { return pagedRoots.has(root) }

/** Compile the tag-free grammar into widths and line markers, without tokens or AST objects. */
export function compileLiteralBBCodePages(source: string, dialect: string): BBCodePages | undefined {
  if (source.length < MIN_PAGED_SOURCE || source.length >= 0x3fffffff || source.includes('[')) return undefined
  const directory: number[] = []
  const words: number[] = []
  const checkpoints: number[] = []
  const lineStarts = [0]
  let line = 0
  let pageStart = 0
  let sourceStart = 0
  let width = 0
  let breaks = 0
  const pushPage = () => {
    const count = words.length - pageStart
    if (count === 0) return
    directory.push(0, width, count, breaks, pageStart, count, sourceStart, 0, 0)
    sourceStart += width
    pageStart = words.length
    width = 0
    breaks = 0
  }
  const push = (size: number, kind: number) => {
    words.push(size * 4 + kind)
    width += size
    if (kind !== 0) breaks++
    if (words.length - pageStart === FANOUT) pushPage()
  }
  let at = 0
  let lastCheckpoint = 0
  let hardBreakEnd = 0
  const lfOnly = !source.includes('\r')
  let first = true
  while (at < source.length) {
    let newline: number
    if (lfOnly) {
      newline = source.indexOf('\n', at)
      if (newline < 0) newline = source.length
    } else {
      newline = at
      while (newline < source.length) {
        const unit = source.charCodeAt(newline)
        if (unit === 10 || unit === 13) break
        newline++
      }
    }
    if (newline > at) {
      if (hardBreakEnd - lastCheckpoint >= 2048) checkpoints.push(lastCheckpoint = hardBreakEnd)
      first = true
      push(newline - at, 0)
    }
    if (newline === source.length) break
    const size = !lfOnly && source.charCodeAt(newline) === 13 && source.charCodeAt(newline + 1) === 10 ? 2 : 1
    at = newline + size
    if (++line % LINES_PER_MARK === 0) lineStarts.push(at)
    push(size, first ? 1 : 2)
    if (!first) hardBreakEnd = at
    first = false
  }
  if (!first && hardBreakEnd - lastCheckpoint >= 2048) checkpoints.push(hardBreakEnd)
  pushPage()
  return { format: PAGE_FORMAT, source, dialect, directory: buildDirectory(directory, false),
    words: Uint32Array.from(words), checkpoints: Uint32Array.from(checkpoints), lineStarts: Uint32Array.from(lineStarts) }
}

function buildDirectory(directory: number[], mixed: boolean): Uint32Array {
  let start = 0
  let end = directory.length / STRIDE
  for (let height = 1; end - start > 1; height++) {
    for (let from = start; from < end; from += FANOUT) {
      const through = Math.min(end, from + FANOUT)
      let branchWidth = 0, count = 0, lines = 0
      let boundaries = 0
      let lastKind = 0
      let lineMask = 3
      const firstKind = directory[from * STRIDE + 8] & 3
      for (let i = from * STRIDE; i < through * STRIDE; i += STRIDE) {
        branchWidth += directory[i + 1]
        if (lines >= 0) lines = directory[i + 3] < 0 ? -1 : lines + directory[i + 3]
        if (mixed) {
          const kinds = directory[i + 8]
          boundaries += directory[i + 7] + Number(lastKind !== 0 && closesBlockBoundary(lastKind, kinds & 3))
          lastKind = (kinds >> 2) & 3
          const mask = kinds >> 4
          lineMask &= (count & 1) ? (mask >> 1) | ((mask & 1) << 1) : mask
        }
        count += directory[i + 2]
      }
      directory.push(height, branchWidth, count, lines, from, through - from, 0, boundaries,
        firstKind | lastKind << 2 | lineMask << 4)
    }
    start = end
    end = directory.length / STRIDE
  }
  return Uint32Array.from(directory)
}

type StoredFrame = [tag: string, points?: string]
type StoredGreen = [kind: string, text: string, leading: number, trailing: number, body: number | StoredGreen[], frame?: StoredFrame]

function framePoints(node: GreenNode): FrameCheckpoint[] {
  const points = frameIndex(node)?.points
  return points ? Array.from({ length: points.count }, (_, i) => points.at(i)!) : []
}

/** Compile a local sidecar with the same parser configuration used by the editor. */
export function compileBBCodePages(source: string, dialect: BBCodeDialect): BBCodePages | undefined {
  if (source.length < MIN_PAGED_SOURCE || source.length >= 0x3fffffff) return undefined
  const literal = compileLiteralBBCodePages(source, dialect)
  if (literal) return literal
  const checkpoints: RootParseCheckpoint[] = []
  const root = parseTokensToGreen(createBBCodeScanner(source), source, {
    dialect,
    frameCheckpoints: true,
    parseStateOut: { stackDepthAtEnd: 0, endAutoClosed: null, rootCheckpoints: checkpoints },
  })
  if (root.kind !== 'document' || root.width !== source.length || !root.childCount) return undefined
  const records: string[] = []
  const recordIndices = new Map<string, number>()
  const branches: Uint32Array[] = []
  const store = (node: GreenNode): StoredGreen => {
    let body: number | StoredGreen[]
    if (node.isLeaf) body = node.innerWidth
    else if (node.childCount < SUM_TREE_THRESHOLD) body = node.children.map(store)
    else body = -branches.push(pack(node))
    const frame = frameIndex(node)
    const stored: StoredGreen = [node.kind, node.text, node.leadingWidth, node.trailingWidth, body]
    if (frame) stored.push(frame.points ? [frame.tag, JSON.stringify(framePoints(node))] : [frame.tag])
    return stored
  }
  const pack = (node: GreenNode): Uint32Array => {
    const directory: number[] = []
    let sourceStart = 0
    for (let at = 0; at < node.childCount; at += FANOUT) {
      const children = node.sliceChildren(at, Math.min(at + FANOUT, node.childCount))
      let width = 0
      let breaks = 0
      let boundaries = 0
      let lastKind = 0
      const firstKind = blockBoundaryKind(children[0].kind)
      for (const child of children) {
        const kind = blockBoundaryKind(child.kind)
        if (lastKind !== 0 && closesBlockBoundary(lastKind, kind)) boundaries++
        lastKind = kind
        width += child.width
        if (breaks < 0) continue
        if (child.kind === 'spacing' || child.kind === 'empty_line') breaks++
        else if (child.kind !== 'paragraph' && child.kind !== 'text') breaks = -1
      }
      const record = JSON.stringify(children.map(store))
      let page = recordIndices.get(record)
      if (page === undefined) {
        page = records.length
        records.push(record)
        recordIndices.set(record, page)
      }
      directory.push(0, width, children.length, breaks, page, children.length, sourceStart,
        boundaries, firstKind | lastKind << 2 | literalLineMask(children) << 4)
      sourceStart += width
    }
    return buildDirectory(directory, true)
  }
  return {
    format: PAGE_FORMAT, source, dialect, directory: pack(root), words: new Uint32Array(),
    checkpoints: Uint32Array.from(checkpoints, mark => mark.offset),
    lineStarts: compileLineStarts(source),
    mixed: { pages: records, branches, rootPoints: framePoints(root), nodeCount: root.childCount, plain: isPlainDocument(root),
      autoClosed: checkpoints.map(mark => mark.autoClosed) },
  }
}

function compileLineStarts(source: string): Uint32Array {
  const starts = [0]
  const newline = /\r\n|[\r\n]/g
  let line = 0
  while (newline.test(source)) {
    if (++line % LINES_PER_MARK === 0) starts.push(newline.lastIndex)
  }
  return Uint32Array.from(starts)
}

function matchesRevision(pages: BBCodePages | undefined, source: string, dialect: string): pages is BBCodePages {
  return !!pages && pages.format === PAGE_FORMAT && pages.dialect === dialect && pages.source === source
}

/** A UTF-16 offset near the saved line, available from the manifest alone. */
export function bbCodeLineStartHint(pages: BBCodePages, line: number): number {
  if (!Number.isSafeInteger(line) || !pages.lineStarts.length) return 0
  const group = Math.min(Math.floor(Math.max(0, line) / LINES_PER_MARK), pages.lineStarts.length - 1)
  return pages.lineStarts[group]
}

/** Locate a saved cursor using sparse physical-line starts, including newlines within tags. */
export function offsetInBBCodePages(
  pages: BBCodePages | undefined, source: string, dialect: string, line: number, column: number,
): number | undefined {
  if (!matchesRevision(pages, source, dialect) || !isUint32Array(pages.lineStarts) || !pages.lineStarts.length ||
    !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) return
  line = Math.max(0, line)
  const group = Math.min(Math.floor(line / LINES_PER_MARK), pages.lineStarts.length - 1)
  let start = pages.lineStarts[group]
  const newline = /\r\n|[\r\n]/g
  newline.lastIndex = start
  for (let remaining = line - group * LINES_PER_MARK; remaining > 0 && newline.test(source); remaining--) {
    start = newline.lastIndex
  }
  const target = Math.min(source.length, start + Math.max(0, column))
  const lineBreak = source.slice(start, target).search(/[\r\n]/)
  return lineBreak === -1 ? target : start + lineBreak
}

/** Only decode the directory spines and leaf pages the syntax consumer touches. */
export function openBBCodePages(pages: BBCodePages, source: string, dialect: string): GreenNode | undefined {
  if (!matchesRevision(pages, source, dialect) ||
    !isUint32Array(pages.directory) || !isUint32Array(pages.words) ||
    !isUint32Array(pages.checkpoints) || pages.directory.length % STRIDE !== 0 ||
    pages.directory.length < STRIDE) return undefined
  const { directory, words, mixed } = pages
  if (mixed && (!Array.isArray(mixed.pages) || !Array.isArray(mixed.autoClosed) ||
    !Array.isArray(mixed.branches) || !Array.isArray(mixed.rootPoints) ||
    mixed.autoClosed.length !== pages.checkpoints.length)) return undefined
  const last = directory.length - STRIDE
  if (directory[last + 1] !== source.length || directory[last + 2] !== (mixed?.nodeCount ?? words.length) ||
    directory[last] > 6) return undefined
  if (!validDirectory(directory, words.length, mixed?.pages.length)) return undefined

  const read = (directory: Uint32Array, i: number): GreenSumNode => {
    const tree = readRow(directory, i)
    if (!mixed) return tree
    const row = i * STRIDE
    const kinds = directory[row + 8]
    rememberLiteralLineMask(tree, kinds >> 4)
    return rememberBlockBoundaries(tree, { first: kinds & 3, last: (kinds >> 2) & 3, boundaries: directory[row + 7] })
  }

  const load = ([kind, text, leading, trailing, body, frame]: StoredGreen): GreenNode => {
    let green: GreenNode
    if (Array.isArray(body)) green = new GreenNode(kind, text, body.map(load), leading, trailing)
    else if (body >= 0) green = new GreenNode(kind, text, [], leading, trailing, body)
    else {
      const branch = mixed!.branches[-body - 1]
      green = GreenNode.fromSumTree(kind, text, read(branch, branch.length / STRIDE - 1), leading, trailing)
      pagedRoots.add(green)
    }
    if (frame?.[1] !== undefined) rememberDeferredFrame(green, frame[0], () => JSON.parse(frame[1]!))
    else if (frame) rememberFrame(green, frame[0])
    return green
  }

  const readRow = (directory: Uint32Array, i: number): GreenSumNode => {
    const row = i * STRIDE
    const height = directory[row]
    const width = directory[row + 1]
    const count = directory[row + 2]
    const lineBreaks = directory[row + 3] | 0
    const from = directory[row + 4]
    const size = directory[row + 5]
    if (height === 0) {
      let items: GreenNode[] | undefined
      return { height, width, count, lineBreaks, get items() {
        if (items) return items
        if (mixed) return items = (JSON.parse(mixed.pages[from] ?? mixed.readPage!(from)) as StoredGreen[]).map(load)
        pages.ensureWords?.(from, from + size)
        items = new Array<GreenNode>(size)
        let offset = directory[row + 6]
        for (let j = 0; j < size; j++) {
          const word = words[from + j]
          const size = word >>> 2
          const kind = word & 3
          items[j] = kind === 0
            ? new GreenNode('paragraph', '', [greenLeaf('text', source.slice(offset, offset + size), size)])
            : greenLeaf(kind === 1 ? 'spacing' : 'empty_line', '', size)
          offset += size
        }
        return items
      } }
    }
    let children: GreenSumNode[] | undefined
    return { height, width, count, lineBreaks, get children() {
      return children ??= Array.from({ length: size }, (_, j) => read(directory, from + j))
    } }
  }
  const root = GreenNode.fromSumTree('document', '', read(directory, last / STRIDE))
  rememberPlainDocument(root, mixed?.plain ?? true)
  if (mixed?.readRootPoints) rememberDeferredFrame(root, '', mixed.readRootPoints)
  else if (mixed) rememberFrame(root, '', mixed.rootPoints)
  pagedRoots.add(root)
  return root
}

/** Locate the records around the caret, following a nested directory when its parent page arrives. */
export function bbCodePayloadsNear(
  pages: BBCodePages, offset: number,
): { records: Set<number>; words: { from: number; to: number }[] } {
  const result = { records: new Set<number>(), words: [] as { from: number; to: number }[] }
  const width = ([, , leading, trailing, body]: StoredGreen): number => {
    if (Array.isArray(body)) return leading + trailing + body.reduce((sum, child) => sum + width(child), 0)
    if (body >= 0) return leading + trailing + body
    const directory = pages.mixed!.branches[-body - 1]
    return leading + trailing + directory[directory.length - STRIDE + 1]
  }
  const lookInside = (nodes: StoredGreen[], local: number) => {
    for (const node of nodes) {
      const size = width(node)
      if (local >= size) { local -= size; continue }
      const [, , leading, trailing, body] = node
      if (local < leading || local >= size - trailing) return
      if (Array.isArray(body)) lookInside(body, local - leading)
      else if (body < 0) find(pages.mixed!.branches[-body - 1], local - leading)
      return
    }
  }
  const find = (directory: Uint32Array, local: number) => {
    let row = directory.length - STRIDE
    while (directory[row] > 0) {
      let child = directory[row + 4] * STRIDE
      const last = child + (directory[row + 5] - 1) * STRIDE
      if (child >= row || last >= row) return
      for (; child < last && local >= directory[child + 1]; child += STRIDE) local -= directory[child + 1]
      row = child
    }
    const include = (at: number) => {
      const from = directory[at + 4]
      if (pages.mixed) result.records.add(from)
      else result.words.push({ from, to: from + directory[at + 5] })
    }
    for (let at = Math.max(0, row - STRIDE * 3); at <= row + STRIDE * 3 && at < directory.length; at += STRIDE) {
      if (directory[at] !== 0) break
      include(at)
    }
    let tail = directory.length - STRIDE
    while (directory[tail] > 0) {
      const next = (directory[tail + 4] + directory[tail + 5] - 1) * STRIDE
      if (next < 0 || next >= tail) return
      tail = next
    }
    include(tail)
    const record = pages.mixed?.pages[directory[row + 4]]
    if (record) lookInside(JSON.parse(record) as StoredGreen[], local)
  }
  const directory = pages.directory
  const root = directory.length - STRIDE
  if (pages.format === PAGE_FORMAT && root >= 0) {
    find(directory, Math.max(0, Math.min(offset, directory[root + 1] - 1)))
  }
  return result
}

function isUint32Array(value: unknown): value is Uint32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint32Array]'
}

function validDirectory(directory: Uint32Array, wordCount: number, pageCount: number | undefined): boolean {
  for (let row = 0; row < directory.length; row += STRIDE) {
    const height = directory[row]
    const count = directory[row + 2]
    const from = directory[row + 4]
    const size = directory[row + 5]
    if (size === 0 || size > FANOUT || count === 0) return false
    if (height === 0) {
      if (size !== count || (pageCount === undefined ? from + size > wordCount : from >= pageCount)) return false
    } else {
      const end = (from + size - 1) * STRIDE
      if (end >= row) return false
      const childHeight = height - 1
      let childrenWidth = 0
      let childrenCount = 0
      for (let child = from * STRIDE; child <= end; child += STRIDE) {
        if (directory[child] !== childHeight) return false
        childrenWidth += directory[child + 1]
        childrenCount += directory[child + 2]
      }
      if (childrenWidth !== directory[row + 1] || childrenCount !== count) return false
    }
  }
  return true
}

export function pageCheckpoints(pages: BBCodePages): RootParseCheckpoint[] {
  return Array.from(pages.checkpoints, (offset, i) => ({ offset, autoClosed: pages.mixed?.autoClosed[i] ?? null }))
}
