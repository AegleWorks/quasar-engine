import { describe, expect, it } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import {
  compileBBCodePages, compileLiteralBBCodePages, isPagedBBCode, offsetInBBCodePages, openBBCodePages, pageCheckpoints,
} from '../BBCode/BBCodePages'
import { parseTokensToGreen, type RootParseCheckpoint } from '../BBCode/Parser'
import { createBBCodeScanner } from '../Lexer/BBCodeLexer'
import type { GreenNode } from '../Syntax/GreenNode'
import { SourceText } from '../Source/SourceText'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'

function syntax(node: GreenNode): unknown {
  return [node.kind, node.text, node.width, node.leadingWidth, node.trailingWidth, node.children.map(syntax)]
}

describe('compiled BBCode pages', () => {
  it.each([
    'Words with ] and á 🖤\r\n\r\n\r\nMore\rMixed\n\n',
    '\r\n\r\n[notice][box]crossed[/notice]\n\n[/box]\n[b]bold[/b] and [url=https://example.test]link[/url]\n',
  ])('round-trips syntax and checkpoints for %j', paragraph => {
    const source = '\r\n\n' + paragraph.repeat(450) + 'tail\ud800\n\n'
    const points: RootParseCheckpoint[] = []
    const reference = parseTokensToGreen(createBBCodeScanner(source), source, {
      dialect: 'miliastry',
      parseStateOut: { rootCheckpoints: points, stackDepthAtEnd: 0, endAutoClosed: null },
    })
    const compiled = compileBBCodePages(source, 'miliastry')!
    expect(compiled).toBeDefined()
    const pages = structuredClone(compiled)
    expect(pageCheckpoints(pages)).toEqual(points)
    expect(openBBCodePages(pages, source, 'miliastry')).toBeDefined()
    const lines = new SourceText(source)
    for (const line of [0, 63, 64, 65, 205, lines.lineCount - 2, lines.lineCount + 100]) {
      expect(offsetInBBCodePages(pages, source, 'miliastry', line, 2)).toBe(lines.offsetAt(line, 2))
    }
    const document = new BBCodeDocumentModel({ source, compiledPages: pages, autoAnalyze: false })
    expect(isPagedBBCode(document.greenRoot!)).toBe(true)
    expect(syntax(document.greenRoot!)).toEqual(syntax(reference))
    const renderer = new HTMLRenderer({ idMode: 'none' })
    const offset = source.lastIndexOf('tail')
    expect(document.redRoot!.findNodeAtOffset(offset + 1)?.range.start).toBe(offset)
    const change = { start: paragraph.length * 200 + 6, end: paragraph.length * 200 + 9, text: '[u]x[/u]' }
    const next = source.slice(0, change.start) + change.text + source.slice(change.end)
    document.applyChange(change, 'local', next)
    const fresh = new BBCodeDocumentModel({ source: next, autoAnalyze: false })
    expect(syntax(document.greenRoot!)).toEqual(syntax(fresh.greenRoot!))
    expect(renderer.render(document.redRoot!)).toBe(renderer.render(fresh.redRoot!))
  })

  it('reparses a sidecar for another revision, dialect, or format', () => {
    const source = '[b]Word[/b]\n\n'.repeat(800)
    const compiled = compileBBCodePages(source, 'miliastry')!
    expect(compileLiteralBBCodePages(source, 'miliastry')).toBeUndefined()
    for (const options of [
      { source: source.replace('Word', 'Edit'), compiledPages: compiled },
      { source, compiledPages: compiled, dialect: 'osu' as const },
      { source, compiledPages: { ...compiled, format: -1 } },
      { source, compiledPages: { ...compiled, directory: new Uint32Array(7) } },
    ]) {
      const document = new BBCodeDocumentModel({ ...options, autoAnalyze: false })
      expect(isPagedBBCode(document.greenRoot!)).toBe(false)
      expect(document.greenRoot!.width).toBe(options.source.length)
    }
  })

  it('restarts inside deep lists and preserves the untouched branch and its Red identity', () => {
    let source = '[list][*]'.repeat(2500) + 'tail'
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const anchor = source.length / 4 | 0
    const id = document.redRoot!.findNodeAtOffset(anchor)!.id
    document.analyze()
    for (let i = 0; i < 10; i++) {
      const at = Math.floor(source.length / 2) + i
      source = source.slice(0, at) + 'q' + source.slice(at)
      document.applyTextUpdate(source)
      expect(document.lastReparsePath).toBe('incremental')
      const reference = parseTokensToGreen(createBBCodeScanner(source), source)
      expect(document.greenRoot!._hash).toBe(reference._hash)
      expect(document.redRoot!.findNodeAtOffset(anchor)!.id).toBe(id)
      expect(document.redRoot!.findNodeAtOffset(at)!.range.start).toBeLessThanOrEqual(at)
    }
    const fresh = new BBCodeDocumentModel({ source, autoAnalyze: false, incremental: false })
    const diagnostics = (model: BBCodeDocumentModel) => model.analyze().diagnostics.items
      .map(item => [item.code, item.range, item.severity])
    expect(diagnostics(document)).toEqual(diagnostics(fresh))
    const renderer = new HTMLRenderer({ idMode: 'none' })
    expect(renderer.render(document.redRoot!)).toBe(renderer.render(fresh.redRoot!))

    // A previously unknown opener can become a real list tag again.
    const unknown = /\[[a-z]*q[a-z]*\]/.exec(source)!
    const start = unknown.index + 1
    const end = unknown.index + unknown[0].length - 1
    document.applyChange({ start, end, text: 'list' })
    const retagged = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(retagged._hash)
  })

  it('hydrates only nearby records inside a persisted wide quote and preserves its checkpoints', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `paragraph ${i} [b]text[/b]\n`).join('')
    const source = `[quote]${lines}[/quote]`
    const pages = compileBBCodePages(source, 'miliastry')!
    const accessed = new Set<number>()
    const records = new Proxy(pages.mixed!.pages, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) accessed.add(Number(key))
        return Reflect.get(target, key, receiver)
      },
    })
    const document = new BBCodeDocumentModel({
      source, compiledPages: { ...pages, mixed: { ...pages.mixed!, pages: records } }, autoAnalyze: false,
    })
    const at = source.indexOf('paragraph 2000') + 3
    expect(document.redRoot!.findNodeAtOffset(at)!.text).toContain('paragraph 2000')
    expect(accessed.size).toBeGreaterThan(0)
    // Debug validation intentionally walks the complete tree on every open.
    if (process.env.QUASAR_VALIDATE_TREES !== '1') expect(accessed.size).toBeLessThan(8)
    document.applyChange({ start: at, end: at, text: 'q' })
    expect(document.lastReparsePath).toBe('incremental')
    const reference = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(reference._hash)
  })

  it('splits a long run of blank CRLF lines and extends the new paragraph locally', () => {
    const source = '\r\n'.repeat(6500)
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    document.applyChange({ start: 6500, end: 6500, text: 'q' })
    expect(document.lastReparseWindow).toEqual({ start: 6500, end: 6503 })
    document.applyChange({ start: 6501, end: 6501, text: ' word' })
    expect(document.lastReparseWindow).toEqual({ start: 6500, end: 6506 })
    const reference = parseTokensToGreen(createBBCodeScanner(document.source), document.source)
    expect(document.greenRoot!._hash).toBe(reference._hash)
  })

  it('restores the diagnostic ranges from each analyzed revision and invalidates them when rules change', () => {
    const paragraph = 'A literal paragraph to make the document wide.\n\n'
    const cut = paragraph.repeat(450)
    const tail = paragraph.repeat(250) + '[unexpected]text[/unexpected]'
    const source = paragraph.repeat(100) + cut + tail
    const start = paragraph.length * 100
    const next = source.slice(0, start) + tail
    const undo = { start, end: start, text: cut }
    const redo = { start, end: start + cut.length, text: '' }
    const document = new BBCodeDocumentModel({ source, autoAnalyze: false })
    const before = document.analyze()
    expect(before.diagnostics.items.length).toBeGreaterThan(0)
    document.applyChange(redo, 'local', next)
    const after = document.analyze()
    expect(after.diagnostics.items.length).toBeGreaterThan(0)
    expect(after.diagnostics.items[0].range!.start).toBe(before.diagnostics.items[0].range!.start - cut.length)
    document.applyChange(undo, 'local', source)
    expect(document.lastReparsePath).toBe('revision_replay')
    expect(document.hasRestoredDiagnostics).toBe(true)
    expect(document.analyze()).toBe(before)
    const nodeDiagnostics: unknown[] = []
    document.redRoot!.walk(node => { nodeDiagnostics.push(...node.diagnostics) })
    expect(nodeDiagnostics).toContain(before.diagnostics.items[0])
    document.applyChange(redo, 'local', next)
    expect(document.analyze()).toBe(after)
    document.semanticAnalyzer.dialect = 'osu'
    document.applyChange(undo, 'local', source)
    expect(document.hasRestoredDiagnostics).toBe(false)
    expect(document.analyze()).not.toBe(before)
  })
})
