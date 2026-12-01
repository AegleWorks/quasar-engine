import { describe, it, expect, vi } from 'vitest'
import { BBCodeDocumentModel } from '../BBCode/BBCodeDocumentModel'
import { HTMLRenderer } from '../Visitors/HTMLRenderer'
import { morphHTML, morphWindowSpan } from '../Visitors/DOMMorpher'
import { computeWindow, morphRedRange } from '../Visitors/windowedMorph'
import { diffRedSumTrees } from '../Syntax/ChildSumTree'
import { REFERENCE_DOCUMENT } from './referenceDocument'

function makeBoxDoc(blocks: number, editedIdx = -1, suffix = ''): string {
  const parts: string[] = []
  for (let i = 0; i < blocks; i++) {
    const body = i === editedIdx ? `Block ${i} ${suffix}` : `Block ${i} body text`
    parts.push(`[box=Box ${i}]${body}[/box]`)
  }
  return parts.join('\n')
}

describe('Windowed Morph (O(log B + Δ))', () => {
  describe('Phase 1: HTMLRenderer.renderSlice & renderChildSlice', () => {
    it('is byte-identical to render(root) on the full reference document', () => {
      const model = new BBCodeDocumentModel({ source: REFERENCE_DOCUMENT })
      const renderer = new HTMLRenderer()
      const full = renderer.render(model.redRoot!)
      const sliced = renderer.renderSlice(model.redRoot!.children)
      expect(sliced).toBe(full)
    })

    it('renders an interior slice of a wide RedSumTree without flattening', () => {
      const src = makeBoxDoc(400)
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const root = model.redRoot!
      expect(root.redTree).not.toBeNull()

      const renderer = new HTMLRenderer()
      const slice = renderer.renderChildSlice(root, 10, 14)
      expect(slice).toContain('Box 5')
      // Confirm slice contains exactly the requested range's boxes
      const fullSlice = renderer.renderSlice(root.sliceChildren(10, 14))
      expect(slice).toBe(fullSlice)
    })
  })

  describe('Phase 2: computeWindow & diffRedSumTrees', () => {
    it('returns null for identical trees and full when reuseRed is disabled (no shared refs)', () => {
      const src = makeBoxDoc(10)
      const m1 = new BBCodeDocumentModel({ source: src, reuseRed: false, autoAnalyze: false })
      const m2 = new BBCodeDocumentModel({ source: src, reuseRed: false, autoAnalyze: false })

      expect(computeWindow(m1.redRoot!, m1.redRoot!)).toBeNull()
      expect(computeWindow(m1.redRoot!.children, m1.redRoot!.children)).toBeNull()
      // Distinct trees with zero shared object references MUST fall back to 'full', never null
      expect(computeWindow(m1.redRoot!, m2.redRoot!)).toBe('full')
    })

    it('expands a single-block edit window by ±1 sibling on flat-array incremental reuse', () => {
      // >2500 chars triggers IncrementalParser while staying < SUM_TREE_THRESHOLD (256 children)
      const src = makeBoxDoc(80)
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const prev = model.redRoot!
      expect(prev.redTree).toBeNull()
      const nextSrc = makeBoxDoc(80, 40, 'EDITED')
      model.applyTextUpdate(nextSrc)
      const next = model.redRoot!

      const win = computeWindow(prev, next)
      expect(win).not.toBeNull()
      expect(win).not.toBe('full')
      if (win && win !== 'full') {
        expect(win.hi - win.lo).toBeLessThanOrEqual(5)
        expect(win.lo).toBeGreaterThan(0)
        expect(win.hi).toBeLessThan(next.childCount)
      }
    })

    it('diffs wide RedSumTree B-trees in O(log B) without flattening', () => {
      const src = makeBoxDoc(600)
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const prev = model.redRoot!
      expect(prev.redTree).not.toBeNull()

      const nextSrc = makeBoxDoc(600, 300, 'CHANGED')
      model.applyTextUpdate(nextSrc)
      const next = model.redRoot!
      expect(next.redTree).not.toBeNull()

      const diff = diffRedSumTrees(prev.redTree!, next.redTree!)
      expect(diff).not.toBeNull()
      // Box 300 sits around child index 600 (each box + '\n' spacing = 2 children)
      expect(diff!.lo).toBeGreaterThan(550)
      expect(diff!.nextHi).toBeLessThan(650)
      expect(diff!.nextHi - diff!.lo).toBeLessThanOrEqual(3)
    })
  })

  describe('Phase 3: DOMMorpher.morphWindowSpan', () => {
    it('reconciles only between startAfter and endBefore, leaving outside <details open> untouched', () => {
      const container = document.createElement('div')
      container.innerHTML =
        '<details data-node-id="a" open><summary>A</summary></details>' +
        '<div data-node-id="b">old B</div>' +
        '<details data-node-id="c" open><summary>C</summary></details>'

      const elA = container.children[0]
      const elC = container.children[2]

      const tpl = document.createElement('template')
      tpl.innerHTML = '<div data-node-id="b" class="updated">new B</div>'
      morphWindowSpan(container, elA, elC, tpl.content)

      expect(container.children[0]).toBe(elA)
      expect(container.children[2]).toBe(elC)
      expect(elA.hasAttribute('open')).toBe(true)
      expect(elC.hasAttribute('open')).toBe(true)
      expect(container.children[1].textContent).toBe('new B')
      expect(container.children[1].getAttribute('class')).toBe('updated')
    })

    it('handles edge spans (startAfter=null and endBefore=null)', () => {
      const container = document.createElement('div')
      container.innerHTML = '<p>one</p><p>two</p><p>three</p>'
      const elTwo = container.children[1]
      const elThree = container.children[2]

      const tpl1 = document.createElement('template')
      tpl1.innerHTML = '<p>ONE</p>'
      morphWindowSpan(container, null, elTwo, tpl1.content)
      expect(container.children[0].textContent).toBe('ONE')
      expect(container.children[1]).toBe(elTwo)

      const tpl2 = document.createElement('template')
      tpl2.innerHTML = '<p>THREE</p><p>FOUR</p>'
      morphWindowSpan(container, elTwo, null, tpl2.content)
      expect(container.children[1]).toBe(elTwo)
      expect(container.children[2]).toBe(elThree)
      expect(container.children[2].textContent).toBe('THREE')
      expect(container.children[3].textContent).toBe('FOUR')
    })
  })

  describe('Phase 4: morphRedRange end-to-end', () => {
    it('is a no-op when prevRoot === nextRoot and invokes renderChildSlice on single-block edits', () => {
      const src = makeBoxDoc(80)
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const renderer = new HTMLRenderer()
      const container = document.createElement('div')

      // Initial render (prevRoot = null) → full
      const r0 = morphRedRange(container, null, model.redRoot!, { renderer })
      expect(r0.mode).toBe('full')

      // Open an off-window <details> box to prove its DOM node & state survive
      const box0 = container.querySelector('details')!
      box0.setAttribute('open', '')
      const allDetailsBefore = Array.from(container.querySelectorAll('details'))
      const lastBoxBefore = allDetailsBefore[allDetailsBefore.length - 1]

      // No-op on same root
      const sliceSpy = vi.spyOn(renderer, 'renderChildSlice')
      const rNoop = morphRedRange(container, model.redRoot!, model.redRoot!, { renderer })
      expect(rNoop.mode).toBe('noop')
      expect(sliceSpy).not.toHaveBeenCalled()

      // Edit box 40 in the middle
      const prevRoot = model.redRoot!
      const nextSrc = makeBoxDoc(80, 40, 'WINDOWED')
      model.applyTextUpdate(nextSrc)
      const rWin = morphRedRange(container, prevRoot, model.redRoot!, { renderer })
      expect(rWin.mode).toBe('window')
      expect(sliceSpy).toHaveBeenCalledTimes(1)

      // Untouched DOM elements keep exact object identity and open state
      const allDetailsAfter = Array.from(container.querySelectorAll('details'))
      expect(allDetailsAfter[0]).toBe(box0)
      expect(allDetailsAfter[0].hasAttribute('open')).toBe(true)
      expect(allDetailsAfter[allDetailsAfter.length - 1]).toBe(lastBoxBefore)

      // Resulting DOM matches a completely fresh full render
      const fresh = document.createElement('div')
      morphHTML(fresh, renderer.render(model.redRoot!))
      // Ignore the runtime `open` attribute we toggled on box0 for the comparison
      box0.removeAttribute('open')
      expect(container.innerHTML).toBe(fresh.innerHTML)
    })

    it('matches a fresh render on wide 600-block SumTree edits and updates only a tiny slice', () => {
      const src = makeBoxDoc(600)
      const model = new BBCodeDocumentModel({ source: src, autoAnalyze: false })
      const renderer = new HTMLRenderer()
      const container = document.createElement('div')

      morphRedRange(container, null, model.redRoot!, { renderer })
      const prevRoot = model.redRoot!

      const nextSrc = makeBoxDoc(600, 300, 'HYPERFAST')
      model.applyTextUpdate(nextSrc)

      const res = morphRedRange(container, prevRoot, model.redRoot!, { renderer })
      expect(res.mode).toBe('window')
      expect(res.hi - res.lo).toBeLessThan(10)
      expect(res.sliceBytes).toBeLessThan(2000)

      const fresh = document.createElement('div')
      fresh.innerHTML = renderer.render(model.redRoot!)
      expect(container.innerHTML).toBe(fresh.innerHTML)
    })
  })
})
