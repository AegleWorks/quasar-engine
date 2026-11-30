// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import {
  BBCodeDocumentModel,
  EditedText,
  HeightSumTree,
  HTMLRenderer,
  OsuPreviewTree,
  SourceText,
  ViewportVirtualizer,
  patchBlocksInto,
  sliceRootForViewport,
  type TextChange,
} from '../index'
import { BracketDepthIndex } from '../Incremental/BracketIndex'

function stripIds(html: string): string {
  return html.replace(/ (?:data-node-id|data-bb-leaf)="[^"]*"/g, '')
}

/** Browser-normalized innerHTML of a fresh full render (normalizes boolean attrs like `hidden` -> `hidden=""`). */
function renderNormalized(renderer: HTMLRenderer, root: NonNullable<BBCodeDocumentModel['redRoot']>): string {
  const ref = document.createElement('div')
  ref.innerHTML = renderer.render(root)
  return ref.innerHTML
}

/** Strip runtime `open=""` on `<details>` when comparing DOM structure against a fresh render. */
function stripOpen(html: string): string {
  return html.replace(/ open=""/g, '')
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeRichDoc(blocks: number): string {
  const parts = new Array<string>(blocks)
  for (let i = 0; i < blocks; i++) {
    switch (i % 5) {
      case 0:
        parts[i] = `[b]Section ${i}[/b] — Notes with [color=#61afef]accent ${i}[/color] and prose text.`
        break
      case 1:
        parts[i] = `[url=https://example.com/${i}]Link ${i}[/url] and [i]italic[/i] body.`
        break
      case 2:
        parts[i] = `[quote=Author${i}]Quote body ${i} with [b]bold[/b].[/quote]`
        break
      case 3:
        parts[i] = `[box=Panel ${i}]Panel content ${i} with [u]underline[/u].[/box]`
        break
      default:
        parts[i] = `Plain paragraph ${i} with [size=120]size[/size] text.`
        break
    }
  }
  return parts.join('\n\n')
}

describe('PieceTree (EditedText) + SourceText zero-flatten invariants', () => {
  it('matches flat string and SourceText across 400 random edits including split CRLF pairs without materializing', () => {
    const rand = mulberry32(0x1337c0de)
    const alphabet = ['abc', 'xyz\n', '\r\n', '\r', '\n', 'hello\r\nworld', '⚡', '']
    let flat = 'first\r\nsecond\nthird\rfourth\r\n'.repeat(60)
    let rope: string | EditedText = EditedText.from(flat)

    // Perform 400 random scattered edits (forces B-Tree splits, concats, and CRLF splits).
    for (let step = 0; step < 400; step++) {
      const start = Math.floor(rand() * (flat.length + 1))
      const maxDel = Math.min(24, flat.length - start)
      const end = start + Math.floor(rand() * (maxDel + 1))
      const ins = alphabet[Math.floor(rand() * alphabet.length)]
      flat = flat.slice(0, start) + ins + flat.slice(end)
      rope = EditedText.replace(rope, start, end, ins)

      if (rope instanceof EditedText) {
        expect(rope.isMaterialized).toBe(false)
      }
      expect(rope.length).toBe(flat.length)

      if (step % 25 === 0) {
        const refText = new SourceText(flat)
        const ropeText = new SourceText(rope)
        expect(ropeText.lineCount).toBe(refText.lineCount)

        // Probe offsets including exact boundaries and CRLF midpoints.
        for (let p = 0; p < 12; p++) {
          const off = Math.floor(rand() * (flat.length + 1))
          expect(ropeText.positionAt(off)).toEqual(refText.positionAt(off))
          if (off < flat.length) {
            expect(rope.charCodeAt(off)).toBe(flat.charCodeAt(off))
          }
          const sliceEnd = Math.min(flat.length, off + 37)
          expect(rope.slice(off, sliceEnd)).toBe(flat.slice(off, sliceEnd))
        }
        for (let p = 0; p < 8; p++) {
          const line = Math.floor(rand() * refText.lineCount)
          expect(ropeText.getLineStart(line)).toBe(refText.getLineStart(line))
          expect(ropeText.getLineEnd(line)).toBe(refText.getLineEnd(line))
          expect(ropeText.getLineText(line)).toBe(refText.getLineText(line))
          expect(ropeText.offsetAt(line, 3)).toBe(refText.offsetAt(line, 3))
        }
        // Probe indexOf / lastIndexOf without materializing.
        const probeAt = Math.floor(rand() * Math.max(1, flat.length))
        if (rope instanceof EditedText) {
          expect(rope.indexOf('\n', probeAt)).toBe(flat.indexOf('\n', probeAt))
          expect(rope.lastIndexOf('\n', probeAt)).toBe(flat.lastIndexOf('\n', probeAt))
          expect(rope.isMaterialized).toBe(false)
        }
      }
    }

    expect(rope.toString()).toBe(flat)
  })

  it('keeps DocumentModel unmaterialized across 60 edits, positionAt queries, and version-only event listeners', () => {
    const doc = makeRichDoc(200)
    const model = new BBCodeDocumentModel({ source: doc, autoAnalyze: false })
    let seenVersions = 0
    model.events.on('document_changed', (e) => {
      if ((e.version ?? 0) > 0) seenVersions++
    })

    const mid = doc.indexOf('prose', Math.floor(doc.length / 2))
    let expected = doc
    for (let i = 0; i < 60; i++) {
      const at = mid + i
      model.applyChange({ start: at, end: at, text: 'a' })
      expected = expected.slice(0, at) + 'a' + expected.slice(at)
      const pos = model.positionAt(at)
      expect(pos).toEqual(new SourceText(expected).positionAt(at))
      expect(model.sourceReader instanceof EditedText).toBe(true)
      if (process.env.QUASAR_VALIDATE_TREES !== '1') {
        expect((model.sourceReader as EditedText).isMaterialized).toBe(false)
      }
    }
    expect(seenVersions).toBe(60)
    expect(model.source).toBe(expected)
  })
})

describe('RunSumTree zero-flatten rich BBCode BlockPatcher', () => {
  it('patches rich BBCode edits, pastes, and deletions incrementally with byte-identical DOM and preserved <details open>', () => {
    const doc = makeRichDoc(260)
    const model = new BBCodeDocumentModel({ source: doc, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })

    // Open a <details> panel near the start and keep its exact DOM node identity across edits.
    const firstBox = el.querySelector('details') as HTMLDetailsElement
    expect(firstBox).not.toBeNull()
    firstBox.open = true

    const mid = doc.indexOf('prose', Math.floor(doc.length / 2))
    const edits: TextChange[] = [
      { start: mid, end: mid, text: 'fast ' },
      { start: mid + 5, end: mid + 5, text: '[b]bold[/b] ' },
      { start: mid, end: mid, text: '\n\n[quote=New]Inserted block[/quote]\n\n' },
      {
        start: mid,
        end: mid,
        text: Array.from({ length: 12 }, (_, k) => `[color=#ff66aa]Paste ${k}[/color]`).join('\n\n') + '\n\n',
      },
      { start: mid, end: mid + 140, text: '' },
    ]

    for (const edit of edits) {
      model.applyChange(edit)
      const stats = patchBlocksInto(el, model.redRoot, { renderer })
      expect(stats.mode).toBe('blocks')
      expect(stats.windowed).toBe(true)
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))
      expect(el.querySelector('details')).toBe(firstBox)
      expect(firstBox.open).toBe(true)
    }
  })
})

describe('Hierarchical giant-container patching', () => {
  it('patches rich markup edits inside a giant [box] in-place without replacing untouched lines or closing <details open>', () => {
    const lines = Array.from(
      { length: 400 },
      (_, i) => `Line ${i}: [b]Item ${i}[/b] with [color=#ff66aa]val=${i}[/color] tail.`,
    )
    const source = `[box=Giant Panel]\n${lines.join('\n')}\n[/box]`
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })

    const details = el.firstElementChild as HTMLDetailsElement
    details.open = true
    const body = details.lastElementChild!
    const firstLine = body.firstElementChild
    const lastLine = body.lastElementChild

    const mid = source.indexOf('tail.', Math.floor(source.length / 2))
    const edits: TextChange[] = [
      { start: mid, end: mid, text: 'EDITED ' },
      { start: mid, end: mid, text: '[u]rich[/u] ' },
      { start: mid, end: mid, text: '\nSplit [i]new line[/i] ' },
      { start: mid, end: mid + 23, text: '' },
    ]

    for (const edit of edits) {
      model.applyChange(edit)
      const stats = patchBlocksInto(el, model.redRoot, { renderer })
      expect(stats).toMatchObject({ mode: 'blocks', windowed: true, patched: 1 })
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))
      expect(el.firstElementChild).toBe(details)
      expect(details.open).toBe(true)
      expect(body.firstElementChild).toBe(firstLine)
      expect(body.lastElementChild).toBe(lastLine)
    }
  })

  it('patches rich edits inside a titled giant [quote=Author] keeping the header and boundary lines intact', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `Quote line ${i} with [b]emphasis[/b].`)
    const source = `[quote=Architect]\n${lines.join('\n')}\n[/quote]`
    const model = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })

    const quote = el.firstElementChild!
    const header = quote.firstElementChild
    const lastLine = quote.lastElementChild
    const mid = source.indexOf('emphasis', Math.floor(source.length / 2))

    model.applyChange({ start: mid, end: mid, text: '[color=#2ee6e2]SUPER [/color]' })
    const stats = patchBlocksInto(el, model.redRoot, { renderer })
    expect(stats).toMatchObject({ mode: 'blocks', windowed: true, patched: 1 })
    expect(el.innerHTML).toBe(renderNormalized(renderer, model.redRoot!))
    expect(el.firstElementChild).toBe(quote)
    expect(quote.firstElementChild).toBe(header)
    expect(quote.lastElementChild).toBe(lastLine)
  })
})

describe('HeightSumTree + ViewportVirtualizer for rich BBCode', () => {
  it('constructs a 1,000,000-block HeightSumTree in O(log B) and computes exact offsets, lookups, and splices', () => {
    let tree = HeightSumTree.createUniform(1_000_000, 24)
    expect(tree.blockCount).toBe(1_000_000)
    expect(tree.totalHeight).toBe(24_000_000)
    expect(tree.offsetOf(500_000)).toBe(12_000_000)
    expect(tree.blockAtOffset(12_000_010)).toEqual({ index: 500_000, top: 12_000_000, height: 24, measured: false })

    tree = tree.setMeasuredHeight(500_000, 120)
    expect(tree.measuredCount).toBe(1)
    expect(tree.totalHeight).toBe(24_000_096)
    expect(tree.offsetOf(500_001)).toBe(12_000_120)
    expect(tree.blockAtOffset(12_000_119)).toEqual({ index: 500_000, top: 12_000_000, height: 120, measured: true })

    tree = tree.splice(100, 110, 50, 30)
    expect(tree.blockCount).toBe(1_000_040)
    expect(tree.totalHeight).toBe(24_000_096 - 10 * 24 + 50 * 30)
    expect(tree.offsetOf(150)).toBe(100 * 24 + 50 * 30)
  })

  it('virtualizes rich BBCode with O(1) offscreen skip, O(log B) onscreen patch, and O(viewport) DOM nodes', () => {
    const doc = makeRichDoc(600)
    const model = new BBCodeDocumentModel({ source: doc, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    const virtualizer = new ViewportVirtualizer({ defaultBlockHeight: 30, defaultOverscan: 6 })

    // Mount viewport strictly in the middle of the document.
    const initial = virtualizer.sync(el, model.redRoot, { scrollTop: 15_000, viewportHeight: 600 }, { renderer })
    expect(initial.mountedBlocks).toBeLessThan(80)
    expect(el.childNodes.length).toBeLessThan(80)
    expect(el.innerHTML).toBe(renderNormalized(renderer, sliceRootForViewport(model.redRoot!, initial.from, initial.to)))

    const firstMounted = el.firstChild
    const lastMounted = el.lastChild

    // 1. Offscreen edit near top of document -> 0 DOM work, identical mounted nodes.
    const topPos = doc.indexOf('prose', 0)
    model.applyChange({ start: topPos, end: topPos, text: 'TOP_EDIT ' })
    const afterTop = virtualizer.sync(el, model.redRoot, { scrollTop: 15_000, viewportHeight: 600 }, { renderer })
    expect(afterTop.stats).toMatchObject({ mode: 'blocks', patched: 0, windowed: true })
    expect(el.firstChild).toBe(firstMounted)
    expect(el.lastChild).toBe(lastMounted)

    // 2. Offscreen edit near bottom of document -> 0 DOM work.
    const botPos = model.source.lastIndexOf('prose')
    model.applyChange({ start: botPos, end: botPos, text: 'BOT_EDIT ' })
    const afterBot = virtualizer.sync(el, model.redRoot, { scrollTop: 15_000, viewportHeight: 600 }, { renderer })
    expect(afterBot.stats).toMatchObject({ mode: 'blocks', patched: 0, windowed: true })
    expect(el.firstChild).toBe(firstMounted)

    // 3. Onscreen edit inside the visible slice -> patches only visible block, byte-identical slice DOM.
    const midBlock = model.redRoot!.childAt(Math.floor((afterBot.from + afterBot.to) / 2))!
    const visPos = midBlock.range.start + Math.floor(midBlock.green.width / 2)
    model.applyChange({ start: visPos, end: visPos, text: 'VISIBLE' })
    const afterVis = virtualizer.sync(el, model.redRoot, { scrollTop: 15_000, viewportHeight: 600 }, { renderer })
    expect(afterVis.stats.windowed).toBe(true)
    expect(afterVis.stats.patched).toBeGreaterThan(0)
    expect(el.innerHTML).toBe(renderNormalized(renderer, sliceRootForViewport(model.redRoot!, afterVis.from, afterVis.to)))

    // 4. Scroll jump to end of document -> mounts only the end slice.
    const jumped = virtualizer.sync(el, model.redRoot, { scrollTop: afterVis.totalHeight - 500, viewportHeight: 600 }, { renderer })
    expect(jumped.to).toBe(model.redRoot!.childCount)
    expect(jumped.mountedBlocks).toBeLessThan(80)
    expect(el.innerHTML).toBe(renderNormalized(renderer, sliceRootForViewport(model.redRoot!, jumped.from, jumped.to)))
  })
})

describe('OsuPreviewTree zero-flatten delta applyChange', () => {
  it('stays unmaterialized on prose bursts, matches full osu parse, and feeds windowed BlockPatcher', () => {
    const doc = makeRichDoc(300)
    const osu = new OsuPreviewTree({ dialect: 'osu' })
    const renderer = new HTMLRenderer({ dialect: 'osu', theme: 'osu' })
    const el = document.createElement('div')

    patchBlocksInto(el, osu.update(doc), { renderer })

    let expected = doc
    const mid = doc.indexOf('prose', Math.floor(doc.length / 2))
    for (let i = 0; i < 30; i++) {
      const at = mid + i
      const root = osu.applyChange({ start: at, end: at, text: 'z' })
      expected = expected.slice(0, at) + 'z' + expected.slice(at)
      expect(osu.sourceReader instanceof EditedText).toBe(true)
      expect((osu.sourceReader as EditedText).isMaterialized).toBe(false)
      const stats = patchBlocksInto(el, root, { renderer })
      expect(stats.windowed).toBe(true)
    }

    // Verify full structural & rendered HTML parity against a fresh osu parse.
    const fresh = new BBCodeDocumentModel({ source: expected, dialect: 'osu', pairing: 'osu', incremental: false, autoAnalyze: false })
    expect(stripIds(el.innerHTML)).toBe(stripIds(renderNormalized(renderer, fresh.redRoot!)))
    expect(osu.source).toBe(expected)

    // Structural tag edit also works seamlessly via applyChange.
    const tagAt = expected.indexOf('prose', 0)
    const rootAfterTag = osu.applyChange({ start: tagAt, end: tagAt, text: '[b]TAG[/b] ' })
    expected = expected.slice(0, tagAt) + '[b]TAG[/b] ' + expected.slice(tagAt)
    patchBlocksInto(el, rootAfterTag, { renderer })
    const fresh2 = new BBCodeDocumentModel({ source: expected, dialect: 'osu', pairing: 'osu', incremental: false, autoAnalyze: false })
    expect(stripIds(el.innerHTML)).toBe(stripIds(renderNormalized(renderer, fresh2.redRoot!)))
  })
})

describe('Front 1 — nested literal text-leaf fast path & O(depth) direct DOM leaf patcher', () => {
  it('patches deeply nested text leaves with zero lexer/parser work, byte-identical DOM, and preserved <details open>', () => {
    const doc = [
      ...Array.from({ length: 100 }, (_, i) => `Spacer paragraph number ${i} with enough text to exceed the incremental threshold`),
      '[centre][size=150][color=#ff66aa][i]Nested target text[/i][/color][/size][/centre]',
      '[box=Panel Title][b]Inside open box[/b][/box]',
      '[url]https://example.com/bare[/url]',
      '[box=[b]Rich Title[/b]]Body text inside rich-titled box[/box]',
    ].join('\n\n')

    const model = new BBCodeDocumentModel({ source: doc, autoAnalyze: false })
    const renderer = new HTMLRenderer({ lineHandles: true, textLeafIds: true })
    const el = document.createElement('div')
    patchBlocksInto(el, model.redRoot, { renderer })

    const boxEl = el.querySelector('details')!
    boxEl.open = true

    const g = globalThis as { __BP_TRACE__?: boolean; __BP_LAST__?: { why?: string } }
    g.__BP_TRACE__ = true
    try {
      // 1. Deeply nested `[centre][size][color][i]` edit -> nested-text-leaf fast path, parse === 0!
      const nestedPos = model.source.indexOf('target')
      model.applyChange({ start: nestedPos, end: nestedPos, text: 'FAST_' })
      expect(model.lastReparseTimings?.parse).toBe(0)
      const s1 = patchBlocksInto(el, model.redRoot, { renderer })
      expect(s1).toMatchObject({ mode: 'blocks', patched: 1, windowed: true })
      expect(g.__BP_LAST__?.why).toBe('nested-text-leaf')
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))

      // 2. Nested `[box][b]` edit -> nested-text-leaf fast path AND preserves `<details open>`!
      const boxPos = model.source.indexOf('Inside open')
      model.applyChange({ start: boxPos, end: boxPos, text: 'LIVE ' })
      expect(model.lastReparseTimings?.parse).toBe(0)
      const s2 = patchBlocksInto(el, model.redRoot, { renderer })
      expect(s2).toMatchObject({ mode: 'blocks', patched: 1, windowed: true })
      expect(g.__BP_LAST__?.why).toBe('nested-text-leaf')
      expect(boxEl.open).toBe(true)
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))

      // 3. Bare `[url]` MUST reject direct leaf patch so `href` updates properly!
      const urlPos = model.source.indexOf('/bare')
      model.applyChange({ start: urlPos + 5, end: urlPos + 5, text: '2' })
      patchBlocksInto(el, model.redRoot, { renderer })
      expect(el.querySelector('a')!.getAttribute('href')).toBe('https://example.com/bare2')
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))

      // 4. Formatted box title `[box=[b]Rich Title[/b]]` + bracket/newline edits fall back cleanly.
      const richBoxPos = model.source.indexOf('Body text')
      model.applyChange({ start: richBoxPos, end: richBoxPos, text: 'Updated ' })
      patchBlocksInto(el, model.redRoot, { renderer })
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))

      // Bracket & newline inside nested leaf safely exit the literal fast path.
      const brPos = model.source.indexOf('FAST_')
      model.applyChange({ start: brPos, end: brPos, text: '[b]bold[/b]\n' })
      patchBlocksInto(el, model.redRoot, { renderer })
      expect(stripOpen(el.innerHTML)).toBe(renderNormalized(renderer, model.redRoot!))
    } finally {
      g.__BP_TRACE__ = false
    }
  })
})

describe('Front 3 — SIMD lineStarts, zero-copy BracketDepthIndex, and idle prewarmIndexes', () => {
  it('matches char-by-char line starts across LF, CRLF, lone CR, and mixed sequences', () => {
    const samples = [
      '',
      'single line',
      'a\nb\nc\n',
      'a\r\nb\r\nc\r\n',
      'a\rb\rc\r',
      'mix\r\n\n\r\r\n\n\rend',
      Array.from({ length: 400 }, (_, i) => `line ${i} content`).join('\n'),
      Array.from({ length: 400 }, (_, i) => `win ${i} content`).join('\r\n'),
    ]

    for (const s of samples) {
      const ref: number[] = [0]
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        if (c === 10) ref.push(i + 1)
        else if (c === 13) {
          if (i + 1 < s.length && s.charCodeAt(i + 1) === 10) i++
          ref.push(i + 1)
        }
      }
      const st = new SourceText(s)
      expect(st.lineStarts).toEqual(ref)

      // EditedText path (with PieceTree edit) must agree on every offset's positionAt/offsetAt.
      const et = EditedText.from(s)
      const stEt = new SourceText(et)
      expect(et.lineCount).toBe(ref.length)
      for (let line = 0; line < Math.min(ref.length, 40); line++) {
        expect(et.getLineStart(line)).toBe(ref[line])
        expect(et.positionAt(ref[line])).toEqual({ line, character: 0 })
        expect(stEt.offsetAt(line, 0)).toBe(ref[line])
      }
    }
  })

  it('rebuilds and incrementally prewarms BracketDepthIndex over EditedText without materializing', () => {
    const base = makeRichDoc(600)
    let reader: EditedText = EditedText.from(base)
    const editPos = base.indexOf('prose', Math.floor(base.length / 2))
    reader = EditedText.replace(reader, editPos, editPos, '[b]extra [color=#fff]nested[/color][/b] ', 0) as EditedText
    reader = EditedText.replace(reader, 10, 10, '[[unmatched ', 0) as EditedText
    expect(reader.isMaterialized).toBe(false)

    // 1. Direct zero-copy rebuild via `forEachChunk` + SIMD `indexOf`
    const idxZeroCopy = new BracketDepthIndex()
    idxZeroCopy.rebuild(reader)
    expect(reader.isMaterialized).toBe(false)

    // 2. Time-budgeted incremental prewarm via `prewarmStep`
    const idxPrewarm = new BracketDepthIndex()
    let slices = 0
    while (!idxPrewarm.prewarmStep(reader, 0.5)) {
      slices++
      if (slices > 200) throw new Error('prewarmStep did not terminate')
    }
    expect(reader.isMaterialized).toBe(false)

    // 3. Compare every sampled offset against a flat-string reference BracketDepthIndex
    const flat = reader.toString()
    const idxRef = new BracketDepthIndex()
    idxRef.rebuild(flat)
    expect(idxZeroCopy.length).toBe(flat.length)
    expect(idxPrewarm.length).toBe(flat.length)

    for (let pos = 0; pos <= flat.length; pos += 1337) {
      expect(idxZeroCopy.depthAt(reader, pos)).toBe(idxRef.depthAt(flat, pos))
      expect(idxPrewarm.depthAt(reader, pos)).toBe(idxRef.depthAt(flat, pos))
      expect(idxZeroCopy.suffixMin(reader, pos)).toBe(idxRef.suffixMin(flat, pos))
      expect(idxPrewarm.suffixMin(reader, pos)).toBe(idxRef.suffixMin(flat, pos))
    }

    // 4. DocumentModel.prewarmIndexes() warms both line + bracket indexes cleanly without materializing
    const model = new BBCodeDocumentModel({ source: base, autoAnalyze: false })
    model.applyChange({ start: editPos, end: editPos, text: 'hello' })
    const validating = process.env.QUASAR_VALIDATE_TREES === '1'
    if (!validating) expect((model.sourceReader as EditedText).isMaterialized).toBe(false)
    let guard = 0
    while (!model.prewarmIndexes(1) && ++guard < 200) {}
    expect(model.prewarmIndexes(1)).toBe(true)
    if (!validating) expect((model.sourceReader as EditedText).isMaterialized).toBe(false)
  })
})
