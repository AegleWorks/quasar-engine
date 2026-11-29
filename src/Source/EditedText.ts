interface Piece {
  text: string
  from: number
  to: number
}

export type SourceReader = string | EditedText
const MAX_PIECES = 24

function append(pieces: Piece[], text: string, from: number, to: number): void {
  if (from >= to) return
  const previous = pieces[pieces.length - 1]
  if (previous?.text === text && previous.to === from) previous.to = to
  else pieces.push({ text, from, to })
}

/** UTF-16 text in shared string slices. The parser materializes only its window. */
export class EditedText {
  private flat: string | undefined

  private constructor(private readonly pieces: readonly Piece[], readonly length: number) {}

  static replace(source: SourceReader, from: number, to: number, text: string): SourceReader {
    const pieces: Piece[] = []
    if (typeof source === 'string') append(pieces, source, 0, from)
    else source.copyRange(pieces, 0, from)
    append(pieces, text, 0, text.length)
    if (typeof source === 'string') append(pieces, source, to, source.length)
    else source.copyRange(pieces, to, source.length)
    const length = source.length - (to - from) + text.length
    if (pieces.length === 0) return ''
    if (pieces.length === 1) return pieces[0].text.slice(pieces[0].from, pieces[0].to)
    const edited = new EditedText(pieces, length)
    return pieces.length > MAX_PIECES ? edited.toString() : edited
  }

  private copyRange(pieces: Piece[], from: number, to: number): void {
    let offset = 0
    for (const p of this.pieces) {
      const left = p.from + Math.max(0, from - offset)
      const right = Math.min(p.to, p.from + to - offset)
      append(pieces, p.text, left, right)
      offset += p.to - p.from
      if (offset >= to) break
    }
  }

  slice(from: number, to = this.length): string {
    if (from < 0) from = Math.max(0, this.length + from)
    if (to < 0) to = Math.max(0, this.length + to)
    let offset = 0
    let text = ''
    for (const p of this.pieces) {
      const left = p.from + Math.max(0, from - offset)
      const right = Math.min(p.to, p.from + to - offset)
      if (left < right) text += p.text.slice(left, right)
      offset += p.to - p.from
      if (offset >= to) break
    }
    return text
  }

  charCodeAt(offset: number): number {
    if (offset < 0 || offset >= this.length) return NaN
    for (const p of this.pieces) {
      const size = p.to - p.from
      if (offset < size) return p.text.charCodeAt(p.from + offset)
      offset -= size
    }
    return NaN
  }

  charAt(offset: number): string {
    const code = this.charCodeAt(offset)
    return Number.isNaN(code) ? '' : String.fromCharCode(code)
  }

  lastIndexOf(character: string, from: number): number {
    if (character.length !== 1) return this.toString().lastIndexOf(character, from)
    from = Math.max(0, Math.min(from, this.length - 1))
    let end = this.length
    for (let i = this.pieces.length - 1; i >= 0; i--) {
      const p = this.pieces[i]
      const start = end - (p.to - p.from)
      if (from >= start) {
        const hit = p.text.lastIndexOf(character, Math.min(p.to - 1, p.from + from - start))
        if (hit >= p.from) return start + hit - p.from
      }
      end = start
    }
    return -1
  }

  toString(): string {
    return this.flat ??= this.slice(0, this.length)
  }
}
