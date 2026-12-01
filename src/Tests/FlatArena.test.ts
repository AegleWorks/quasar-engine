import { describe, it, expect } from 'vitest'
import {
  FlatNodeKind,
  FLAT_BYTES_PER_NODE,
  FLAT_FLAG_AUTO_CLOSED,
  FLAT_FLAG_RAW,
  FLAT_FLAG_UNCLOSED,
  parseFlatBBCode,
  renderFlatHTML,
  renderFlatBBCode,
} from '../Syntax/FlatArena'
import { REFERENCE_DOCUMENT } from './referenceDocument'

describe('FlatSyntaxArena (Data-Oriented SoA AST)', () => {
  it('packs every node into a single contiguous 28-byte-per-node ArrayBuffer', () => {
    const arena = parseFlatBBCode(REFERENCE_DOCUMENT)
    expect(arena.count).toBeGreaterThan(20)
    expect(arena.byteLength).toBe(arena.capacity * FLAT_BYTES_PER_NODE)
    expect(arena.widths[0]).toBe(REFERENCE_DOCUMENT.length)
    // All TypedArray views share the exact same underlying ArrayBuffer slab
    expect(arena.starts.buffer).toBe(arena.buffer)
    expect(arena.widths.buffer).toBe(arena.buffer)
    expect(arena.parents.buffer).toBe(arena.buffer)
    expect(arena.firstChild.buffer).toBe(arena.buffer)
    expect(arena.nextSibling.buffer).toBe(arena.buffer)
    expect(arena.kinds.buffer).toBe(arena.buffer)
    expect(arena.flags.buffer).toBe(arena.buffer)
  })

  it('parses nested tags, attributes, raw code blocks, and unknown literal tags', () => {
    const src = '[b]Hello [color=#ff0000]Red[/color][/b]\n[code][b]not bold[/b][/code]\n[unknown]lit[/unknown]'
    const arena = parseFlatBBCode(src)
    expect(arena.widths[0]).toBe(src.length)

    // Only one real Bold node (the one inside [code] is raw text)
    expect(arena.countKind(FlatNodeKind.Bold)).toBe(1)
    expect(arena.countKind(FlatNodeKind.Color)).toBe(1)
    expect(arena.countKind(FlatNodeKind.Code)).toBe(1)

    const colorIdx = arena.queryKind(FlatNodeKind.Color)[0]
    expect(arena.attrOf(colorIdx)).toBe('#ff0000')
    expect(arena.rawSlice(colorIdx)).toBe('[color=#ff0000]Red[/color]')

    const codeIdx = arena.queryKind(FlatNodeKind.Code)[0]
    expect((arena.flags[codeIdx] & FLAT_FLAG_RAW) !== 0).toBe(true)
    const codeChild = arena.firstChild[codeIdx]
    expect(arena.textOf(codeChild)).toBe('[b]not bold[/b]')
  })

  it('handles auto-closed mismatched tags, unclosed EOF tags, and self-terminating list items', () => {
    const src = '[b][i]crossed[/b][list][*]one[*]two[/list][u]open'
    const arena = parseFlatBBCode(src)
    expect(arena.widths[0]).toBe(src.length)

    const italicIdx = arena.queryKind(FlatNodeKind.Italic)[0]
    expect((arena.flags[italicIdx] & FLAT_FLAG_AUTO_CLOSED) !== 0).toBe(true)

    const underlineIdx = arena.queryKind(FlatNodeKind.Underline)[0]
    expect((arena.flags[underlineIdx] & FLAT_FLAG_UNCLOSED) !== 0).toBe(true)

    expect(arena.countKind(FlatNodeKind.ListItem)).toBe(2)
  })

  it('preserves box title whitespace while trimming standard attributes', () => {
    const src = '[box= My Title ][color= #00ff00 ]ok[/color][/box]'
    const arena = parseFlatBBCode(src)
    const boxIdx = arena.queryKind(FlatNodeKind.Box)[0]
    const colorIdx = arena.queryKind(FlatNodeKind.Color)[0]
    expect(arena.attrOf(boxIdx)).toBe(' My Title ')
    expect(arena.attrOf(colorIdx)).toBe('#00ff00')
  })

  it('resolves deepest node at any UTF-16 offset with zero allocations', () => {
    const src = 'abc[b]def[i]ghi[/i][/b]xyz'
    const arena = parseFlatBBCode(src)

    const atGhi = arena.findAtOffset(src.indexOf('ghi') + 1)
    expect(arena.kinds[atGhi]).toBe(FlatNodeKind.Text)
    expect(arena.textOf(atGhi)).toBe('ghi')
    expect(arena.kinds[arena.parents[atGhi]]).toBe(FlatNodeKind.Italic)

    const atEnd = arena.findAtOffset(src.indexOf('xyz') + 1)
    expect(arena.textOf(atEnd)).toBe('xyz')
    expect(arena.parents[atEnd]).toBe(0)
  })

  it('renders clean escaped HTML directly from SoA arrays without recursion overflow', () => {
    const html = renderFlatBBCode(
      '[b]A & <B>[/b][url=https://example.com]link[/url][url=javascript:alert(1)]bad[/url][color=#ff00aa]c[/color]',
    )
    expect(html).toContain('<strong>A &amp; &lt;B&gt;</strong>')
    expect(html).toContain('<a href="https://example.com" rel="noopener noreferrer" target="_blank">link</a>')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('<span style="color:#ff00aa;">c</span>')

    // Deep nesting beyond call stack safety stays iterative and never throws
    const deep = '[b]'.repeat(400) + 'core' + '[/b]'.repeat(400)
    const deepArena = parseFlatBBCode(deep)
    const deepHtml = renderFlatHTML(deepArena)
    expect(deepHtml).toContain('core')
  })
})
