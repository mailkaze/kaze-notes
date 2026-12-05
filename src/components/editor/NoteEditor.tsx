import type { Editor } from '@tiptap/core'
import { Selection, TextSelection, type EditorState } from '@tiptap/pm/state'
import { EditorContent, useEditor, type UseEditorOptions } from '@tiptap/react'
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent as ReactDragEvent } from 'react'
import { hasContent, parseContent, previewFromDoc } from '../../lib/docText'
import { noteBg } from '../../lib/colors'
import { t } from '../../lib/i18n'
import {
  createConflictCopy,
  discardRejected,
  markClean,
  markDirty,
  registerFlush,
  rejectedVersion,
  setFullscreen,
  setPendingFirst,
  updateNote,
  useApp,
} from '../../state/store'
import { insertFiles, linkTarget, registerLiveEditor } from './attachment'
import { EmojiMenu, EmojiMenuController, emojiSuggestionKey } from './EmojiMenu'
import { createExtensions } from './extensions'
import { FormatToolbar } from './FormatToolbar'
import { LockedNote } from './LockedNote'
import { NoteHeader } from './NoteHeader'
import { setPendingFirstMode } from './pendingFirst'
import './editor.css'

const SAVE_DELAY = 600
const MAX_WAIT = 3000

function hasFiles(data: DataTransfer | null): boolean {
  return Boolean(data && Array.from(data.types).includes('Files'))
}

/** Sustituye el documento por la versión llegada de otro dispositivo, sin historial y sin disparar el guardado. */
function applyRemoteContent(editor: Editor, content: string) {
  const { state, view } = editor
  let doc
  try {
    const json = parseContent(content)
    doc = json ? state.schema.nodeFromJSON(json) : state.schema.topNodeType.createAndFill()
  } catch {
    return
  }
  if (!doc || doc.eq(state.doc)) return
  const { anchor, head } = state.selection
  const tr = state.tr.replaceWith(0, state.doc.content.size, doc.content)
  const size = tr.doc.content.size
  tr.setSelection(TextSelection.between(tr.doc.resolve(Math.min(anchor, size)), tr.doc.resolve(Math.min(head, size))))
  view.dispatch(tr.setMeta('addToHistory', false).setMeta('preventUpdate', true))
}

export function NoteEditor({ noteId }: { noteId: string }) {
  const exists = useApp((s) => Boolean(s.notes[noteId]))
  // Una nota protegida no monta el editor (ni su contenido) hasta desbloquearla.
  const locked = useApp((s) => Boolean(s.notes[noteId]?.locked) && s.unlockedNoteId !== noteId)
  if (!exists) return null
  return locked ? <LockedNote noteId={noteId} /> : <EditorScreen noteId={noteId} />
}

function EditorScreen({ noteId }: { noteId: string }) {
  const note = useApp((s) => s.notes[noteId])
  const tooLarge = useApp((s) => s.sync.tooLarge.includes(noteId))
  // Cambia con cada escritura rechazada de esta nota.
  const rejected = useApp((s) => s.sync.rejected[noteId])
  const [initial] = useState(() => useApp.getState().notes[noteId])
  // Lo que se ve al abrir: el texto que la nube rechazó, si se conserva aquí (el editor nace con él).
  const [shown] = useState(() => {
    const version = rejectedVersion(noteId)
    return { title: version?.title ?? initial.title, content: version?.content ?? initial.content }
  })
  const [title, setTitle] = useState(shown.title)
  const [emoji] = useState(() => new EmojiMenuController())
  const titleRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // ---------- Guardado con debounce ----------
  const dirtyKey = `note:${noteId}`
  const saved = useRef({ title: initial.title, content: initial.content })
  const pending = useRef({ dirty: false, timer: 0, since: 0, title: shown.title })
  const latest = useRef<EditorState | null>(null)
  // Fuerza a aplicar lo llegado de otro dispositivo que no chocó con los cambios locales sin guardar.
  const [resync, setResync] = useState(0)
  // Tras un rechazo de la nube, el siguiente guardado parte de la versión de la nube (no es un conflicto).
  const rebase = useRef(false)

  const flush = useCallback(() => {
    const p = pending.current
    window.clearTimeout(p.timer)
    p.timer = 0
    p.since = 0
    if (!p.dirty) return
    p.dirty = false
    const state = latest.current
    if (state) {
      const json = state.doc.toJSON()
      const local = { title: p.title, content: JSON.stringify(json) }
      // Versión de otro dispositivo que no se aplicó al editor porque había cambios sin guardar.
      const remote = useApp.getState().notes[noteId] ?? saved.current
      // Tras un rechazo se reenvía todo lo que difiere de la nube.
      const base = rebase.current ? remote : saved.current
      rebase.current = false
      const here = { title: local.title !== base.title, content: local.content !== base.content }
      const there = { title: remote.title !== base.title, content: remote.content !== base.content }
      // Solo es conflicto un campo cambiado en los dos lados con valores distintos.
      const conflict = (f: 'title' | 'content') => here[f] && there[f] && remote[f] !== local[f]
      if (conflict('title') || conflict('content')) {
        // No se sobrescribe: se guarda como nota aparte y después se escribe la versión local.
        createConflictCopy(noteId, remote)
      }
      // Lo cambiado en los dos lados ya está en la copia (o coincide): deja de contar como cambio remoto.
      saved.current = {
        title: here.title && there.title ? remote.title : base.title,
        content: here.content && there.content ? remote.content : base.content,
      }
      // Solo se guarda lo cambiado aquí.
      const patch: { title?: string; content?: string; preview?: string } = {}
      if (here.title) patch.title = local.title
      if (here.content) {
        patch.content = local.content
        patch.preview = previewFromDoc(json)
      }
      if ((here.title || here.content) && updateNote(noteId, patch)) {
        saved.current = { title: patch.title ?? saved.current.title, content: patch.content ?? saved.current.content }
      }
      // Lo cambiado solo en el otro dispositivo pasa al editor con los efectos de más abajo.
      if ((there.title && !here.title) || (there.content && !here.content)) setResync((n) => n + 1)
    }
    markClean(dirtyKey)
  }, [noteId, dirtyKey])

  const schedule = useCallback(() => {
    const p = pending.current
    p.dirty = true
    markDirty(dirtyKey)
    const now = Date.now()
    if (!p.since) p.since = now
    window.clearTimeout(p.timer)
    p.timer = window.setTimeout(flush, Math.max(0, Math.min(SAVE_DELAY, p.since + MAX_WAIT - now)))
  }, [flush, dirtyKey])

  useEffect(() => {
    const unregister = registerFlush(flush)
    return () => {
      unregister()
      flush()
    }
  }, [flush])

  // ---------- Editor ----------
  // Opciones creadas una sola vez: useEditor llama a setOptions (y redibuja todo el documento,
  // destruyendo las vistas de los nodos) cada vez que recibe objetos distintos en un render.
  const [options] = useState<UseEditorOptions>(() => ({
    extensions: createExtensions({ emoji, reorderableTasks: true }),
    content: parseContent(shown.content) ?? '',
    autofocus: !shown.title && !hasContent(parseContent(shown.content)) ? 'start' : false,
    editorProps: {
      attributes: { class: 'note-body', spellcheck: 'true', 'aria-label': t('Note text', 'Texto de la nota') },
      handleDrop: (view, event, _slice, moved) => {
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (moved || files.length === 0) return false
        // Se inserta donde se suelta, no al final.
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })
        insertFiles(view, noteId, files, at?.pos ?? view.state.doc.content.size)
        return true
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData
        const files = Array.from(data?.files ?? [])
        if (!data || files.length === 0) return false
        // Imagen copiada o ficheros del Finder; si hay texto con HTML (p. ej. una hoja de cálculo) se pega el texto.
        if (data.getData('text/html') && data.getData('text/plain').trim()) return false
        insertFiles(view, noteId, files)
        return true
      },
      handleKeyDown: (view, event) => {
        // ProseMirror anula siempre Esc, así que la salida de pantalla completa se gestiona aquí
        // (salvo que Esc cierre antes el menú de emojis).
        if (event.key === 'Escape') {
          if (emojiSuggestionKey.getState(view.state)?.active || !useApp.getState().fullscreen) return false
          setFullscreen(false)
          return true
        }
        if (event.key !== 'ArrowUp' || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false
        const { selection, doc } = view.state
        if (!selection.empty || selection.from !== Selection.atStart(doc).from) return false
        titleRef.current?.focus()
        return true
      },
      handleDOMEvents: {
        // Cmd/Ctrl+clic abre el enlace (el clic normal solo coloca el cursor).
        click: (_view, event) => {
          if (!(event.metaKey || event.ctrlKey)) return false
          const link = (event.target as Element | null)?.closest?.('a[href]')
          if (!(link instanceof HTMLAnchorElement)) return false
          event.preventDefault()
          // El atributo tal cual: `link.href` resolvería "example.com" como una ruta de esta app. Una ruta relativa
          // ("/ruta", "#ancla") sí se abre en esta app, como antes.
          const raw = link.getAttribute('href') ?? ''
          const target = linkTarget(raw) ?? (/^[/.?#]/.test(raw) ? linkTarget(link.href) : null)
          if (target) window.open(target, '_blank', 'noopener,noreferrer')
          return true
        },
      },
    },
    onCreate: ({ editor: e }) => {
      latest.current = e.state
    },
    onTransaction: ({ editor: e }) => {
      latest.current = e.state
    },
    onUpdate: () => schedule(),
    onBlur: () => emoji.hide(),
  }))
  const editor = useEditor(options)

  // Las subidas que terminan después de cerrar y reabrir la nota actualizan este editor.
  useEffect(() => registerLiveEditor(noteId, editor), [noteId, editor])

  // ---------- Cambios llegados de otro dispositivo ----------
  // Con cambios locales sin guardar no se aplican: `flush` une los campos y conserva como nota aparte lo que choca.
  const remoteContent = note?.content
  const remoteTitle = note?.title
  useEffect(() => {
    if (remoteContent === undefined || pending.current.dirty || remoteContent === saved.current.content) return
    saved.current.content = remoteContent
    applyRemoteContent(editor, remoteContent)
  }, [editor, remoteContent, resync])
  useEffect(() => {
    if (remoteTitle === undefined || pending.current.dirty || remoteTitle === saved.current.title) return
    saved.current.title = remoteTitle
    pending.current.title = remoteTitle
    setTitle(remoteTitle)
  }, [remoteTitle, resync])

  // ---------- Modo "Pendientes arriba" ----------
  // Se guarda en la nota: al abrirla, o si lo cambia otro dispositivo, el editor lo sigue sin reordenar nada.
  const pendingFirst = Boolean(note?.pendingFirst)
  useEffect(() => setPendingFirstMode(editor.view, pendingFirst), [editor, pendingFirst])
  const togglePendingFirst = () => {
    setPendingFirstMode(editor.view, !pendingFirst, true)
    setPendingFirst(noteId, !pendingFirst)
  }

  // ---------- Texto que la nube rechazó ----------
  // Vuelve al editor (también al abrir la nota más tarde) y queda pendiente: la siguiente edición lo reenvía.
  useEffect(() => {
    const version = rejected === undefined ? null : rejectedVersion(noteId)
    if (!version) return
    const p = pending.current
    // Con cambios sin guardar, el editor ya tiene lo último escrito.
    if (!p.dirty) {
      if (version.content !== undefined) applyRemoteContent(editor, version.content)
      if (version.title !== undefined) {
        p.title = version.title
        setTitle(version.title)
      }
    }
    rebase.current = true
    p.dirty = true
    markDirty(dirtyKey)
  }, [editor, rejected, noteId, dirtyKey])

  const discardRejectedText = () => {
    discardRejected(noteId)
    const p = pending.current
    window.clearTimeout(p.timer)
    Object.assign(p, { dirty: false, timer: 0, since: 0 })
    rebase.current = false
    markClean(dirtyKey)
    const current = useApp.getState().notes[noteId]
    if (!current) return
    saved.current = { title: current.title, content: current.content }
    p.title = current.title
    setTitle(current.title)
    applyRemoteContent(editor, current.content)
  }

  // Soltar ficheros fuera del editor nunca debe hacer que el navegador abra el fichero.
  useEffect(() => {
    const block = (e: DragEvent) => {
      if (hasFiles(e.dataTransfer)) e.preventDefault()
    }
    window.addEventListener('dragover', block)
    window.addEventListener('drop', block)
    return () => {
      window.removeEventListener('dragover', block)
      window.removeEventListener('drop', block)
    }
  }, [])

  const onTitleChange = (e: ChangeEvent<HTMLInputElement>) => {
    setTitle(e.target.value)
    pending.current.title = e.target.value
    schedule()
  }

  // Ficheros soltados en la nota pero fuera del texto (cabecera, márgenes): al final.
  const onDrop = (e: ReactDragEvent) => {
    if (e.nativeEvent.defaultPrevented) return
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    e.preventDefault()
    insertFiles(editor.view, noteId, files, editor.state.doc.content.size)
  }

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length) insertFiles(editor.view, noteId, files)
  }

  if (!note) return null
  return (
    <div
      className="note-editor"
      data-colored={note.color ? 'true' : 'false'}
      style={{ background: noteBg(note.color) }}
      onDragOver={(e) => hasFiles(e.dataTransfer) && e.preventDefault()}
      onDrop={onDrop}
    >
      <NoteHeader note={note} />
      <FormatToolbar
        editor={editor}
        onAttach={() => fileRef.current?.click()}
        pendingFirst={pendingFirst}
        onTogglePendingFirst={togglePendingFirst}
      />
      {/* El indicador de sincronización solo lo explica en un tooltip, que en el iPad no se ve. */}
      {tooLarge && (
        <p className="note-too-large" role="alert">
          {t(
            'This note is too large to save (max 1 MB). Your latest changes are not saved: delete something or move part of it to another note.',
            'Esta nota es demasiado grande para guardarse (máx. 1 MB). Los últimos cambios no se han guardado: borra algo o pasa una parte a otra nota.',
          )}
        </p>
      )}
      {rejected !== undefined && (
        <p className="note-too-large" role="alert">
          {t('The cloud did not accept the latest changes of this note', 'La nube no ha aceptado los últimos cambios de esta nota')}
          {` (${rejectedVersion(noteId)?.reason ?? ''}). `}
          {t(
            'They are kept on this device and sent again with your next edit.',
            'Se conservan en este dispositivo y se vuelven a enviar con tu próxima edición.',
          )}{' '}
          <button type="button" className="note-notice-action" onClick={discardRejectedText}>
            {t('Discard', 'Descartar')}
          </button>
        </p>
      )}
      <div className="note-scroll">
        <div className="note-page">
          <input
            ref={titleRef}
            className="note-title"
            value={title}
            onChange={onTitleChange}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === 'ArrowDown') && !e.nativeEvent.isComposing) {
                e.preventDefault()
                editor.commands.focus('start')
              }
            }}
            placeholder={t('Title', 'Título')}
            aria-label={t('Title', 'Título')}
            enterKeyHint="next"
            autoComplete="off"
          />
          <EditorContent editor={editor} className="note-content" />
        </div>
      </div>
      <input ref={fileRef} type="file" multiple hidden onChange={onPickFiles} />
      <EmojiMenu controller={emoji} />
    </div>
  )
}
