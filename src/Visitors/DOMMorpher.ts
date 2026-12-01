/**
 * DocumentEngine — DOMMorpher
 *
 * Reconciles and morphs an existing HTML DOM tree in-place to match a new HTML string.
 * Operating on pure HTML string output from HTMLRenderer means ZERO changes to Quasar AST schemas.
 *
 * Features:
 * - In-place attribute synchronization
 * - In-place text node value updates
 * - Preserves state of unchanged elements (spoilers, audio/video, selections)
 * - Zero extra wrapper <div> elements
 */

export function morphHTML(container: HTMLElement, newHTML: string): void {
  if (container.firstChild === null) {
    container.innerHTML = newHTML
    return
  }

  const template = document.createElement('template')
  template.innerHTML = newHTML

  morphNodes(container, template.content, true)
}

/**
 * Reconcile ONLY the DOM span strictly between `startAfter` (exclusive; null =
 * start of `container`) and `endBefore` (exclusive; null = end of `container`)
 * against the nodes in `fragment`.
 *
 * Complexity is O(|span| + |fragment|): nodes outside the span are never read,
 * iterated, or mutated, preserving their DOM identity and interactive runtime
 * state (`<details open>`, `.open`, media playback, selections).
 */
export function morphWindowSpan(
  container: HTMLElement,
  startAfter: Node | null,
  endBefore: Node | null,
  fragment: DocumentFragment,
): void {
  // Collect only the existing nodes inside (startAfter, endBefore)
  const oldSpan: Node[] = []
  let cur: Node | null = startAfter ? startAfter.nextSibling : container.firstChild
  while (cur !== null && cur !== endBefore) {
    oldSpan.push(cur)
    cur = cur.nextSibling
  }

  const fragNodes = fragment.childNodes
  const newSpan: Node[] = new Array(fragNodes.length)
  for (let i = 0; i < fragNodes.length; i++) newSpan[i] = fragNodes[i]

  // Trim identical prefix and suffix inside the window
  const limit = Math.min(oldSpan.length, newSpan.length)
  let lo = 0
  while (lo < limit && oldSpan[lo].isEqualNode(newSpan[lo])) lo++

  let oldHi = oldSpan.length - 1
  let newHi = newSpan.length - 1
  while (oldHi >= lo && newHi >= lo && oldSpan[oldHi].isEqualNode(newSpan[newHi])) {
    oldHi--
    newHi--
  }

  if (lo > oldHi && lo > newHi) return

  const suffixAnchor: Node | null = oldHi + 1 < oldSpan.length ? oldSpan[oldHi + 1] : endBefore
  const oldLen = oldHi - lo + 1
  const newLen = newHi - lo + 1
  const maxLen = Math.max(oldLen, newLen)

  for (let i = 0; i < maxLen; i++) {
    const oldNode = i < oldLen ? oldSpan[lo + i] : undefined
    const newNode = i < newLen ? newSpan[lo + i] : undefined

    if (!oldNode && newNode) {
      container.insertBefore(newNode, suffixAnchor)
    } else if (oldNode && !newNode) {
      container.removeChild(oldNode)
    } else if (oldNode && newNode) {
      if (oldNode.nodeType === 3 && newNode.nodeType === 3) {
        if (oldNode.nodeValue !== newNode.nodeValue) {
          oldNode.nodeValue = newNode.nodeValue
        }
      } else if (
        oldNode.nodeType === 1 &&
        newNode.nodeType === 1 &&
        (oldNode as Element).tagName === (newNode as Element).tagName
      ) {
        reconcileElement(oldNode as Element, newNode as Element, true)
      } else {
        container.replaceChild(newNode, oldNode)
      }
    }
  }
}

/**
 * Reconcile `parent`'s children against `newParent`'s.
 *
 * Children are paired positionally, which is why the identical prefix and
 * suffix are trimmed first: without that, inserting a single node near the
 * start shifts every following sibling by one, so each one compares against the
 * wrong counterpart and gets rewritten — the exact cascade a morpher exists to
 * avoid.
 *
 * Trimming uses `isEqualNode`, a native deep structural comparison. A subtree
 * that compares equal is left completely untouched: no recursion, no attribute
 * loops, and — because the DOM node is never replaced — any runtime state it
 * holds (open spoilers, media playback, selection) survives for free.
 *
 * Note on keys: the obvious next step would be pairing by `data-node-id`, but
 * those are regenerated on every parse. Measured on a one-character edit,
 * **zero** ids survive a rebuild, so keying on them would make every node look
 * new and reduce the morpher to a full replacement. That needs identity that is
 * stable across re-parses first.
 */
function morphNodes(parent: Node, newParent: Node, moveNewNodes: boolean): void {
  const oldNodes = parent.childNodes
  const newNodes = newParent.childNodes

  // ── Phase 1: trim the identical prefix and suffix ──────────────
  // Nothing is mutated here, so reading the live NodeLists is safe.
  const limit = Math.min(oldNodes.length, newNodes.length)

  let lo = 0
  while (lo < limit && oldNodes[lo].isEqualNode(newNodes[lo])) lo++

  let oldHi = oldNodes.length - 1
  let newHi = newNodes.length - 1
  while (oldHi >= lo && newHi >= lo && oldNodes[oldHi].isEqualNode(newNodes[newHi])) {
    oldHi--
    newHi--
  }

  // Everything matched — this whole level is already correct.
  if (lo > oldHi && lo > newHi) return

  // ── Phase 2: reconcile only the window between them ────────────
  // Snapshot before touching anything: the loop mutates `parent`, which would
  // shift a live NodeList underneath us. Only the changed window is copied.
  const oldChildren: Node[] = []
  for (let i = lo; i <= oldHi; i++) oldChildren.push(oldNodes[i])
  const newChildren: Node[] = []
  for (let i = lo; i <= newHi; i++) newChildren.push(newNodes[i])

  // Insertions must land before the preserved suffix, not at the end. Captured
  // now, while indices still refer to the pre-mutation DOM.
  const suffixAnchor: Node | null = oldNodes[oldHi + 1] ?? null

  const maxLen = Math.max(oldChildren.length, newChildren.length)

  for (let i = 0; i < maxLen; i++) {
    const oldNode = oldChildren[i]
    const newNode = newChildren[i]

    if (!oldNode && newNode) {
      parent.insertBefore(moveNewNodes ? newNode : newNode.cloneNode(true), suffixAnchor)
    } else if (oldNode && !newNode) {
      parent.removeChild(oldNode)
    } else if (oldNode && newNode) {
      if (oldNode.nodeType === 3 && newNode.nodeType === 3) {
        // Text node: update nodeValue in-place
        if (oldNode.nodeValue !== newNode.nodeValue) {
          oldNode.nodeValue = newNode.nodeValue
        }
      } else if (
        oldNode.nodeType === 1 &&
        newNode.nodeType === 1 &&
        (oldNode as Element).tagName === (newNode as Element).tagName
      ) {
        reconcileElement(oldNode as Element, newNode as Element, moveNewNodes)
      } else {
        // Different tag or nodeType: replace node
        oldNode.parentNode!.replaceChild(moveNewNodes ? newNode : newNode.cloneNode(true), oldNode)
      }
    }
  }
}

/**
 * Reconcile two HTML elements of the same tag in-place.
 * Syncs attributes, preserves interactive states (<details open>, .open classes),
 * and recursively morphs child nodes.
 */
export function morphElement(oldEl: Element, newEl: Element): void {
  reconcileElement(oldEl, newEl, false)
}

/** Adopt inserted subtrees from a freshly parsed, disposable template. */
export function morphTemplateElement(oldEl: Element, newEl: Element): void {
  reconcileElement(oldEl, newEl, true)
}

function reconcileElement(oldEl: Element, newEl: Element, moveNewNodes: boolean): void {
  // Preserve interactive runtime states (such as <details open> for spoilerboxes and boxes)
  if (oldEl.tagName === 'DETAILS' && oldEl.hasAttribute('open')) {
    newEl.setAttribute('open', '')
  }
  if (oldEl.classList.contains('open')) {
    newEl.classList.add('open')
  }
  if (oldEl.classList.contains('is-open')) {
    newEl.classList.add('is-open')
  }
  // osu!'s spoilerbox: the same state as a class, and its caret would go with it.
  if (oldEl.classList.contains('js-spoilerbox--open')) {
    newEl.classList.add('js-spoilerbox--open')
  }

  // Sync attributes in-place.
  //
  // `attributes` se recorre por índice: `Array.from` asignaba un array
  // por elemento y por sentido, dos por pareja morfada, y esto corre
  // sobre la ventana cambiada en cada pulsación.
  const newAttrs = newEl.attributes
  for (let i = 0; i < newAttrs.length; i++) {
    const attr = newAttrs[i]
    if (oldEl.getAttribute(attr.name) !== attr.value) {
      oldEl.setAttribute(attr.name, attr.value)
    }
  }
  // Hacia atrás: quitar un atributo compacta la colección viva, y
  // recorrerla hacia delante mientras se borra se salta el siguiente.
  const oldAttrs = oldEl.attributes
  for (let i = oldAttrs.length - 1; i >= 0; i--) {
    const name = oldAttrs[i].name
    if (!newEl.hasAttribute(name)) {
      oldEl.removeAttribute(name)
    }
  }

  // El ORDEN de los atributos también es parte del render: el canvas se
  // compara con él byte a byte. Un elemento creado cuando el nodo aún no
  // tenía id y actualizado después lleva el `data-node-id` al final, y
  // `setAttribute` no reordena. Raro (solo si el orden difiere), así que el
  // camino caliente sigue sin asignar arrays.
  {
    const a = oldEl.attributes
    const b = newEl.attributes
    let ordered = a.length === b.length
    if (ordered) {
      for (let i = 0; i < a.length; i++) {
        if (a[i].name !== b[i].name) { ordered = false; break }
      }
    }
    if (!ordered) {
      for (let i = a.length - 1; i >= 0; i--) oldEl.removeAttribute(a[i].name)
      for (let i = 0; i < b.length; i++) oldEl.setAttribute(b[i].name, b[i].value)
    }
  }

  // Morph child nodes recursively
  morphNodes(oldEl, newEl, moveNewNodes)
}
