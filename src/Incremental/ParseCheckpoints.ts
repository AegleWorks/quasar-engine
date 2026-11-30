import type { RootParseCheckpoint } from '../BBCode/Parser'

interface Piece<T> {
  points: readonly T[]
  from: number
  to: number
  shift: number
}

const MAX_PIECES = 24

function pointAt<T extends { offset: number }>(piece: Piece<T>, index: number): T {
  const point = piece.points[index]
  return piece.shift === 0 ? point : { ...point, offset: point.offset + piece.shift }
}

/** Sorted root checkpoints in shared slices with relative suffix shifts. */
export class ParseCheckpoints<T extends { offset: number } = RootParseCheckpoint> {
  readonly count: number

  private constructor(private readonly pieces: readonly Piece<T>[], readonly registryVersion: number) {
    this.count = pieces.reduce((sum, piece) => sum + piece.to - piece.from, 0)
  }

  static from<T extends { offset: number }>(points: readonly T[], registryVersion: number): ParseCheckpoints<T> {
    return new ParseCheckpoints(points.length ? [{ points, from: 0, to: points.length, shift: 0 }] : [], registryVersion)
  }

  at(index: number): T | undefined {
    if (index < 0) return undefined
    for (const piece of this.pieces) {
      const size = piece.to - piece.from
      if (index < size) return pointAt(piece, piece.from + index)
      index -= size
    }
    return undefined
  }

  /** Insertion index immediately after the checkpoints at or before `offset`. */
  after(offset: number): number {
    let index = 0
    for (const piece of this.pieces) {
      const target = offset - piece.shift
      if (piece.points[piece.to - 1].offset <= target) {
        index += piece.to - piece.from
        continue
      }
      let lo = piece.from
      let hi = piece.to
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2)
        if (piece.points[mid].offset <= target) lo = mid + 1
        else hi = mid
      }
      return index + lo - piece.from
    }
    return index
  }

  private appendRange(target: Piece<T>[], from: number, to: number, shift: number): void {
    let index = 0
    for (const piece of this.pieces) {
      const left = Math.max(piece.from, piece.from + from - index)
      const right = Math.min(piece.to, piece.from + to - index)
      if (left < right) {
        const bias = piece.shift + shift
        if (piece.points.length >= 1024 && (right - left) * 16 < piece.points.length) {
          const points = piece.points.slice(left, right)
          target.push({ points, from: 0, to: points.length, shift: bias })
        } else {
          target.push({ points: piece.points, from: left, to: right, shift: bias })
        }
      }
      index += piece.to - piece.from
      if (index >= to) break
    }
  }

  replace(from: number, to: number, inserted: readonly T[], delta: number): ParseCheckpoints<T> {
    const pieces: Piece<T>[] = []
    this.appendRange(pieces, 0, from, 0)
    if (inserted.length) pieces.push({ points: inserted, from: 0, to: inserted.length, shift: 0 })
    this.appendRange(pieces, to, this.count, delta)
    if (pieces.length <= MAX_PIECES) return new ParseCheckpoints(pieces, this.registryVersion)

    const points: T[] = []
    for (const piece of pieces) {
      for (let i = piece.from; i < piece.to; i++) points.push(pointAt(piece, i))
    }
    return ParseCheckpoints.from(points, this.registryVersion)
  }
}
