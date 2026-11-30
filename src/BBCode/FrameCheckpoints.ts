import { ParseCheckpoints } from '../Incremental/ParseCheckpoints'
import type { GreenNode } from '../Syntax/GreenNode'

export const FRAME_CHECKPOINT_DISTANCE = 384

export interface FrameCheckpoint {
  readonly offset: number
  readonly autoClosed: readonly string[] | null
  readonly overflow: readonly (readonly [tag: string, count: number])[]
  /** Before a list item opens, its predecessor has already closed. */
  readonly itemBoundary?: boolean
}

export interface FrameResume {
  readonly tags: readonly string[]
  readonly start: FrameCheckpoint
  readonly end: FrameCheckpoint
  readonly points: FrameCheckpoint[]
  matched: boolean
  captureOverflow?: boolean
  /** Set only when every outgoing parser component except overflow matched. */
  outgoingOverflow?: FrameCheckpoint['overflow']
}

interface FrameIndex {
  readonly tag: string
  readonly points?: ParseCheckpoints<FrameCheckpoint>
}

const frames = new WeakMap<GreenNode, FrameIndex>()
const deferredSpines = new WeakSet<GreenNode>()
const neutralTags = new WeakSet<GreenNode>()

export function rememberDeferredFrameSpine(node: GreenNode): void { deferredSpines.add(node) }
export function isDeferredFrameSpine(node: GreenNode): boolean { return deferredSpines.has(node) }
export function rememberNeutralTag(node: GreenNode): void { neutralTags.add(node) }
export function isNeutralTag(node: GreenNode): boolean { return neutralTags.has(node) }

export function frameIndex(node: GreenNode): FrameIndex | undefined {
  return frames.get(node)
}

export function rememberFrame(node: GreenNode, tag: string, points?: readonly FrameCheckpoint[]): void {
  frames.set(node, { tag, points: points && points.length >= 2 ? ParseCheckpoints.from(points, 0) : undefined })
}

export function rememberDeferredFrame(node: GreenNode, tag: string, read: () => readonly FrameCheckpoint[] | undefined): void {
  let cached: ParseCheckpoints<FrameCheckpoint> | undefined
  frames.set(node, {
    tag,
    get points() {
      if (!cached) {
        const points = read()
        if (points && points.length >= 2) cached = ParseCheckpoints.from(points, 0)
      }
      return cached
    },
  })
}

export function rememberFrameIndex(node: GreenNode, tag: string, points: ParseCheckpoints<FrameCheckpoint>): void {
  frames.set(node, { tag, points })
}

export function copyFrame(
  from: GreenNode, to: GreenNode, start: number, end: number, delta: number, fresh: readonly FrameCheckpoint[] = [],
): void {
  const frame = frames.get(from)
  if (!frame) return
  const points = frame.points
  if (!points) {
    frames.set(to, frame)
    return
  }
  const inserted: FrameCheckpoint[] = []
  for (const point of fresh) {
    if (point.offset > 0 && start + point.offset < end + delta) {
      inserted.push({ ...point, offset: start + point.offset })
    }
  }
  frames.set(to, {
    tag: frame.tag,
    points: points.replace(points.after(start), points.after(end - 1), inserted, delta),
  })
}
