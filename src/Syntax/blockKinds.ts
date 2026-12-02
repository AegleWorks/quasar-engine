/**
 * Block-kind classification shared by Syntax (`GreenNode` O(1) `blockCount`
 * monoid summary) and BBCode (`isBlockKind`).
 *
 * Lives under `Syntax/` so `GreenNode` can maintain `blockCount` without
 * introducing a circular dependency on `BBCode/`.
 */

import type { NodeKind } from '../Types/core'

export const RENDERED_AS_BLOCK: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'notice', 'wnotice', 'spoilerbox', 'box', 'boxw', 'list', 'quote', 'code', 'svg',
  'heading', 'center', 'right', 'left', 'align', 'imagemap', 'document',
  'list_item', 'spacing', 'empty_line', 'paragraph',
  'tables', 'table_row', 'gallery', 'columns', 'separator', 'scroll', 'container',
  'profilecard', 'beatmap', 'progress', 'divider', 'score',
  'composition', 'pane',
])

const COUNTED_BLOCK_KINDS: ReadonlySet<string> = new Set<string>(
  Array.from(RENDERED_AS_BLOCK).filter(
    k => k !== 'document' && k !== 'empty_line' && k !== 'spacing',
  ),
)

export function isBlockKind(kind: NodeKind): boolean {
  return RENDERED_AS_BLOCK.has(kind)
}

/**
 * Returns `1` if `kind` counts as a content block (a rendered block other than
 * `document`, `empty_line`, or `spacing`), else `0`.
 *
 * Fast-paths the most frequent non-block kinds before consulting the Set.
 */
export function isCountedBlockKind(kind: string): number {
  switch (kind) {
    case 'text':
    case 'spacing':
    case 'empty_line':
    case 'document':
    case 'bold':
    case 'italic':
    case 'underline':
    case 'strikethrough':
    case 'color':
    case 'url':
    case 'font_size':
    case 'inline_code':
    case 'image':
    case 'audio':
    case 'youtube':
    case 'spoiler':
    case 'profile':
    case 'discarded_tag':
      return 0
    case 'paragraph':
    case 'box':
    case 'boxw':
    case 'spoilerbox':
    case 'center':
    case 'left':
    case 'right':
    case 'align':
    case 'quote':
    case 'notice':
    case 'wnotice':
    case 'list':
    case 'list_item':
    case 'heading':
    case 'code':
    case 'svg':
    case 'imagemap':
    case 'tables':
    case 'table_row':
    case 'gallery':
    case 'columns':
    case 'separator':
    case 'scroll':
    case 'container':
    case 'profilecard':
    case 'beatmap':
    case 'progress':
    case 'divider':
    case 'score':
    case 'composition':
    case 'pane':
      return 1
    default:
      return COUNTED_BLOCK_KINDS.has(kind) ? 1 : 0
  }
}
