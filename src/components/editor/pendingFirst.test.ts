import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExtensions } from './extensions'
import { setPendingFirstMode } from './pendingFirst'

const editors: Editor[] = []

afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy())
  document.body.replaceChildren()
})

/** Editor montado en la página como el de la app (casillas con asa); sin conectar, un checkbox no avisa del cambio. */
function makeEditor(content: string): Editor {
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: createExtensions({ reorderableTasks: true }),
    content,
  })
  editors.push(editor)
  return editor
}

function list(...items: [string, boolean][]): string {
  const li = items.map(([text, checked]) => `<li data-type="taskItem" data-checked="${checked}"><p>${text}</p></li>`)
  return `<ul data-type="taskList">${li.join('')}</ul>`
}

/** Casillas de la nota en orden: "x" si está marcada. */
function items(editor: Editor): string[] {
  const out: string[] = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'taskItem') out.push(`${node.attrs.checked ? 'x' : ' '} ${node.firstChild?.textContent}`)
  })
  return out
}

/** Posición de la casilla con ese texto. */
function posOf(editor: Editor, text: string): number {
  let at = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'taskItem' && node.firstChild?.textContent === text) at = pos
  })
  return at
}

/** Pulsa el checkbox de la casilla con ese texto. */
function click(editor: Editor, text: string) {
  const li = editor.view.nodeDOM(posOf(editor, text)) as HTMLElement
  li.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
}

describe('pending on top mode', () => {
  it('is off by default, and while off a checked item keeps its place', () => {
    const editor = makeEditor(list(['uno', false], ['dos', false], ['tres', false]))
    click(editor, 'uno')
    expect(items(editor)).toEqual(['x uno', '  dos', '  tres'])

    setPendingFirstMode(editor.view, true)
    setPendingFirstMode(editor.view, false)
    click(editor, 'dos')
    expect(items(editor)).toEqual(['x uno', 'x dos', '  tres'])
  })

  it('moves a checked item below the pending ones and an unchecked one back above the checked ones', () => {
    const editor = makeEditor(list(['uno', false], ['dos', false], ['tres', false]))
    setPendingFirstMode(editor.view, true)
    click(editor, 'uno')
    expect(items(editor)).toEqual(['  dos', '  tres', 'x uno'])
    click(editor, 'dos')
    expect(items(editor)).toEqual(['  tres', 'x dos', 'x uno'])
    click(editor, 'uno')
    expect(items(editor)).toEqual(['  tres', '  uno', 'x dos'])
  })

  it('opening a note in this mode does not reorder it (only an edit does)', () => {
    // La nota acaba en lista: el primer cambio del editor le añade el párrafo final.
    const editor = makeEditor(list(['uno', true], ['dos', false]))
    setPendingFirstMode(editor.view, true)
    expect(items(editor)).toEqual(['x uno', '  dos'])
  })

  it('sorts nested lists within themselves', () => {
    const nested = list(['a1', false], ['a2', false])
    const editor = makeEditor(`<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>a</p>${nested}</li></ul>${list(['b', false])}`)
    setPendingFirstMode(editor.view, true)
    click(editor, 'a1')
    expect(items(editor)).toEqual(['  a', '  a2', 'x a1', '  b'])
    click(editor, 'a')
    expect(items(editor)).toEqual(['  b', 'x a', '  a2', 'x a1'])
  })

  it('undo after checking restores the item unchecked in its place', () => {
    const editor = makeEditor(list(['uno', false], ['dos', false]))
    setPendingFirstMode(editor.view, true)
    click(editor, 'uno')
    expect(items(editor)).toEqual(['  dos', 'x uno'])
    editor.commands.undo()
    expect(items(editor)).toEqual(['  uno', '  dos'])
  })

  it('Enter at the end of a checked item adds the new item to the pending ones, with the cursor in it', () => {
    const editor = makeEditor(list(['uno', false], ['dos', true]))
    setPendingFirstMode(editor.view, true)
    editor.commands.setTextSelection(posOf(editor, 'dos') + 5)
    editor.commands.splitListItem('taskItem')
    editor.commands.insertContent('tres')
    expect(items(editor)).toEqual(['  uno', '  tres', 'x dos'])
    expect(editor.state.selection.$from.parent.textContent).toBe('tres')
  })

  it('turning it on puts the pending items first, keeping their order and the cursor', () => {
    const editor = makeEditor(list(['uno', true], ['dos', false], ['tres', true], ['cuatro', false]))
    // Cursor en "cuatro", tras la "c".
    editor.commands.setTextSelection(posOf(editor, 'cuatro') + 3)
    setPendingFirstMode(editor.view, true, true)
    expect(items(editor)).toEqual(['  dos', '  cuatro', 'x uno', 'x tres'])
    const { $from } = editor.state.selection
    expect($from.parent.textContent).toBe('cuatro')
    expect($from.parentOffset).toBe(1)
  })
})

describe('task checkbox', () => {
  it('checking an item does not focus the editor (on a phone that opens the keyboard)', async () => {
    const editor = makeEditor(list(['uno', false]))
    const focus = vi.spyOn(editor.view, 'focus')
    const domFocus = vi.spyOn(editor.view.dom, 'focus')
    click(editor, 'uno')
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(items(editor)).toEqual(['x uno'])
    expect(focus).not.toHaveBeenCalled()
    expect(domFocus).not.toHaveBeenCalled()
  })
})
