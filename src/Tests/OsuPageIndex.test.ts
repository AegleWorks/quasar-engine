import { expect, it } from 'vitest'
import { OsuPageIndex } from '../Osu/OsuPageIndex'
import type { OsuTokenPage } from '../Osu/OsuTokenStore'

function page(width: number, tokens: number, bracketNet = 0, danglingOpenerMask = 0): OsuTokenPage {
  return {
    raw: new Array(tokens), paired: [], byteWidth: width, byteOrigin: 0,
    forced: new Uint8Array(), collapsed: new Uint8Array(), caseOk: new Uint8Array(), tagCodes: new Uint8Array(),
    tagMask: 0, newlineCount: 0, unmatchedOpenCount: Math.max(0, bracketNet),
    bracketNet, bracketMinPrefix: Math.min(0, bracketNet), crossesOutMask: 0, danglingOpenerMask,
  }
}

it('keeps token and UTF-16 offsets exact through arbitrary page width changes and splices', () => {
  const pages = Array.from({ length: 190 }, (_, i) => page(2 + i % 20, 1 + i % 9, i % 3 - 1, 1 << (i % 5)))
  const index = new OsuPageIndex(pages)
  for (let edit = 0; edit < 250; edit++) {
    const at = (edit * 31) % pages.length
    if (edit % 3 === 0) {
      pages[at].byteWidth += 5
      pages[at].danglingOpenerMask = 0
      index.refresh(at)
    } else {
      const replace = Math.min(pages.length - at, edit % 5)
      const inserted = Array.from({ length: edit % 4 }, (_, i) => page(1 + edit + i, 1 + i, i - 1))
      pages.splice(at, replace, ...inserted)
      index.splice(at, replace, ...inserted)
    }

    let width = 0
    let tokens = 0
    let mask = 0
    for (let i = 0; i < pages.length; i++) {
      expect(index.at(i)).toBe(pages[i])
      expect(index.offset(i, 'width')).toBe(width)
      expect(index.offset(i, 'tokens')).toBe(tokens)
      expect(index.find(width + pages[i].byteWidth - 1, 'width')).toBe(i)
      expect(index.find(tokens, 'tokens')).toBe(i)
      expect(index.hasDanglingOpenerBefore(i, 16)).toBe(Boolean(mask & 16))
      width += pages[i].byteWidth
      tokens += pages[i].raw.length
      mask |= pages[i].danglingOpenerMask
    }
    let depth = 2
    let min = depth
    for (const item of pages.slice(at)) {
      min = Math.min(min, depth + item.bracketMinPrefix)
      depth += item.bracketNet
    }
    expect(index.suffixBracketMin(at, 2)).toBe(min)
    expect(index.width).toBe(width)
    expect(index.tokens).toBe(tokens)
  }
})
