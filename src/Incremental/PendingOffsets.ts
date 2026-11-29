/** Sorted tag offsets carried across an incremental parse. */
interface OffsetPiece {
  readonly offsets: readonly number[]
  readonly from: number
  readonly to: number
  readonly shift: number
}

// Keep lookup and retained snapshots bounded even when an editing session
// repeatedly cuts different parts of the same list.
const MAX_PIECES = 32

function lowerBound(piece: OffsetPiece, target: number): number {
  let lo = piece.from
  let hi = piece.to
  target -= piece.shift
  if (target <= piece.offsets[lo]) return lo
  if (target > piece.offsets[hi - 1]) return hi
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (piece.offsets[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function whole(offsets: readonly number[]): OffsetPiece {
  return { offsets, from: 0, to: offsets.length, shift: 0 }
}

function lastOffset(piece: OffsetPiece): number {
  return piece.offsets[piece.to - 1] + piece.shift
}

function slicePiece(piece: OffsetPiece, from: number, to: number, shift: number): OffsetPiece {
  if (from === piece.from && to === piece.to && shift === piece.shift) return piece
  // A tiny survivor of a large deletion should release the old backing array.
  if (piece.offsets.length >= 1024 && (to - from) * 16 < piece.offsets.length) {
    return { ...whole(piece.offsets.slice(from, to)), shift }
  }
  return { offsets: piece.offsets, from, to, shift }
}

export class PendingOffsets {
  private constructor(private readonly lists: ReadonlyMap<string, readonly OffsetPiece[]>) {}

  static fromOffsets(offsets: ReadonlyMap<string, readonly number[]>): PendingOffsets {
    const lists = new Map<string, readonly OffsetPiece[]>()
    for (const [kind, list] of offsets) {
      if (list.length > 0) lists.set(kind, [whole(list)])
    }
    return new PendingOffsets(lists)
  }

  firstAtOrAfter(kind: string, target: number): number {
    const pieces = this.lists.get(kind)
    if (pieces === undefined) return -1
    for (const piece of pieces) {
      if (lastOffset(piece) < target) continue
      return piece.offsets[lowerBound(piece, target)] + piece.shift
    }
    return -1
  }

  /** Replace the old window and translate its untouched suffix by `delta`. */
  replace(
    start: number,
    end: number,
    delta: number,
    born: ReadonlyMap<string, readonly number[]>,
  ): PendingOffsets {
    const updated = new Map<string, readonly OffsetPiece[]>()
    for (const [kind, pieces] of this.lists) {
      const newOffsets = born.get(kind)
      if (newOffsets === undefined && (
        lastOffset(pieces[pieces.length - 1]) < start ||
        (delta === 0 && this.firstAtOrAfter(kind, start) >= end)
      )) {
        updated.set(kind, pieces)
        continue
      }
      const result: OffsetPiece[] = []
      let inserted = false
      const insert = () => {
        if (!inserted && newOffsets !== undefined && newOffsets.length > 0) result.push(whole(newOffsets))
        inserted = true
      }
      for (const piece of pieces) {
        const left = lowerBound(piece, start)
        const right = lowerBound(piece, end)
        if (left === piece.to) {
          result.push(piece)
        } else {
          if (left > piece.from) result.push(slicePiece(piece, piece.from, left, piece.shift))
          if (right < piece.to) {
            insert()
            result.push(slicePiece(piece, right, piece.to, piece.shift + delta))
          }
        }
      }
      insert()
      if (result.length > MAX_PIECES) {
        const offsets: number[] = []
        for (const { offsets: previous, from, to, shift } of result) {
          for (let i = from; i < to; i++) offsets.push(previous[i] + shift)
        }
        updated.set(kind, [whole(offsets)])
      } else if (result.length > 0) {
        updated.set(kind, result)
      }
    }
    for (const [kind, offsets] of born) {
      if (!this.lists.has(kind) && offsets.length > 0) updated.set(kind, [whole(offsets)])
    }
    return new PendingOffsets(updated)
  }
}
