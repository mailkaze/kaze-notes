import { Extension } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

// Modo "Pendientes arriba": en cada lista de casillas van primero las pendientes y después las marcadas.
const pendingFirstKey = new PluginKey<boolean>('pendingFirst')

/** Orden de los elementos de la lista con las pendientes primero (cada grupo en su orden), o null si ya está así. */
function pendingFirstOrder(list: ProseMirrorNode): number[] | null {
  const pending: number[] = []
  const checked: number[] = []
  list.forEach((child, _offset, index) => (child.attrs.checked ? checked : pending).push(index))
  const order = [...pending, ...checked]
  return order.some((from, to) => from !== to) ? order : null
}

/** Reordena en `tr` las listas de casillas con las pendientes primero; el cursor se mueve con su casilla. */
function sortTaskLists(tr: Transaction): boolean {
  const lists: number[] = []
  tr.doc.descendants((node, pos) => {
    if (node.isTextblock) return false
    if (node.type.name === 'taskList') lists.push(pos)
  })
  const { selection } = tr
  let { anchor, head } = selection
  let changed = false
  // De atrás adelante: las listas anidadas antes que la suya. Reordenar no cambia tamaños: las posiciones siguen valiendo.
  for (let i = lists.length - 1; i >= 0; i--) {
    const list = tr.doc.nodeAt(lists[i])
    const order = list && pendingFirstOrder(list)
    if (!list || !order) continue
    const start = lists[i] + 1
    const oldStart: number[] = []
    const newStart: number[] = []
    let at = start
    list.forEach((child) => {
      oldStart.push(at)
      at += child.nodeSize
    })
    at = start
    for (const index of order) {
      newStart[index] = at
      at += list.child(index).nodeSize
    }
    const move = (pos: number) => {
      const index = oldStart.findIndex((s, n) => pos >= s && pos < s + list.child(n).nodeSize)
      return index < 0 ? pos : newStart[index] + pos - oldStart[index]
    }
    anchor = move(anchor)
    head = move(head)
    tr.replaceWith(start, start + list.content.size, order.map((index) => list.child(index)))
    changed = true
  }
  if (!changed) return false
  if (selection instanceof TextSelection) tr.setSelection(TextSelection.create(tr.doc, anchor, head))
  else if (selection instanceof NodeSelection) tr.setSelection(NodeSelection.create(tr.doc, anchor))
  return true
}

export const PendingFirst = Extension.create({
  name: 'pendingFirst',

  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: pendingFirstKey,
        state: {
          init: () => false,
          apply: (tr, enabled) => tr.getMeta(pendingFirstKey) ?? enabled,
        },
        // Solo tras una edición: lo que llega de otro dispositivo, o lo que otro plugin añade al abrir la nota
        // (p. ej. el párrafo final), no se reordena aquí para no provocar un guardado.
        appendTransaction: (transactions, _old, state) => {
          if (!pendingFirstKey.getState(state)) return null
          const isEdit = (tr: Transaction) => {
            const root: Transaction = tr.getMeta('appendedTransaction') ?? tr
            return tr.docChanged && root.docChanged && !root.getMeta('preventUpdate')
          }
          if (!transactions.some(isEdit)) return null
          const tr = state.tr
          return sortTaskLists(tr) ? tr : null
        },
      }),
    ]
  },
})

/** Activa o desactiva el modo en el editor; con `sort`, al activarlo reordena ya las listas (sin entrar en el historial). */
export function setPendingFirstMode(view: EditorView, enabled: boolean, sort = false) {
  if (!sort && pendingFirstKey.getState(view.state) === enabled) return
  const tr = view.state.tr.setMeta(pendingFirstKey, enabled)
  if (enabled && sort && sortTaskLists(tr)) tr.setMeta('addToHistory', false)
  view.dispatch(tr)
}
