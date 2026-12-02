// @vitest-environment jsdom
import { EditorSelection, EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { basicSetup } from '@uiw/react-codemirror'
import { afterEach, describe, expect, it } from 'vitest'
import { caseShortcutExtension } from '../editor-case'

const views: EditorView[] = []

afterEach(() => {
  while (views.length > 0) {
    views.pop()?.destroy()
  }
  document.body.innerHTML = ''
})

function createView(
  doc: string,
  selection?: EditorSelection | { anchor: number; head?: number },
  extraExtensions: Extension[] = []
) {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [
        basicSetup({ lineNumbers: true, foldGutter: false, autocompletion: true }),
        caseShortcutExtension,
        ...extraExtensions,
      ],
    }),
    parent,
  })
  views.push(view)
  return view
}

function pressShortcut(
  target: EventTarget,
  key: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}
) {
  const event = new KeyboardEvent('keydown', {
    key,
    keyCode: key.toUpperCase().charCodeAt(0),
    bubbles: true,
    cancelable: true,
    ...modifiers,
  })
  target.dispatchEvent(event)
  return event
}

function pressUndo(view: EditorView) {
  const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform)
  return pressShortcut(view.contentDOM, 'z', isMac ? { metaKey: true } : { ctrlKey: true })
}

describe('editor case shortcuts', () => {
  it('converts selected text to lowercase on Ctrl+Cmd+L and keeps selection', () => {
    const view = createView('SELECT FooBar FROM Users', { anchor: 7, head: 13 })
    const event = pressShortcut(view.contentDOM, 'l', { ctrlKey: true, metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('SELECT foobar FROM Users')
    expect(view.state.selection.main.anchor).toBe(7)
    expect(view.state.selection.main.head).toBe(13)
  })

  it('converts selected text to uppercase on Ctrl+Cmd+U and keeps selection', () => {
    const view = createView('select FooBar from users', { anchor: 7, head: 13 })
    const event = pressShortcut(view.contentDOM, 'u', { ctrlKey: true, metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('select FOOBAR from users')
    expect(view.state.selection.main.anchor).toBe(7)
    expect(view.state.selection.main.head).toBe(13)
  })

  it('works even when CapsLock produces uppercase event.key', () => {
    const view = createView('SELECT AbC', { anchor: 7, head: 10 })
    pressShortcut(view.contentDOM, 'L', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('SELECT abc')

    pressShortcut(view.contentDOM, 'U', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('SELECT ABC')
  })

  it('preserves backward selection direction', () => {
    const view = createView('SELECT FooBar', { anchor: 13, head: 7 })
    pressShortcut(view.contentDOM, 'u', { ctrlKey: true, metaKey: true })

    expect(view.state.doc.toString()).toBe('SELECT FOOBAR')
    expect(view.state.selection.main.anchor).toBe(13)
    expect(view.state.selection.main.head).toBe(7)
  })

  it('does nothing when selection is empty', () => {
    let transactions = 0
    const view = createView('SELECT FooBar', { anchor: 7 }, [
      EditorView.updateListener.of((update) => {
        if (update.docChanged || update.selectionSet) transactions += 1
      }),
    ])

    const event = pressShortcut(view.contentDOM, 'l', { ctrlKey: true, metaKey: true })
    expect(event.defaultPrevented).toBe(false)
    expect(view.state.doc.toString()).toBe('SELECT FooBar')
    expect(view.state.selection.main.anchor).toBe(7)
    expect(view.state.selection.main.head).toBe(7)
    expect(transactions).toBe(0)
  })

  it('does not dispatch a no-op transaction when selected text is already in target case', () => {
    let docChanges = 0
    const view = createView('select foobar', { anchor: 7, head: 13 }, [
      EditorView.updateListener.of((update) => {
        if (update.docChanged) docChanges += 1
      }),
    ])

    const event = pressShortcut(view.contentDOM, 'l', { ctrlKey: true, metaKey: true })
    expect(event.defaultPrevented).toBe(true)
    expect(docChanges).toBe(0)
    expect(view.state.selection.main.anchor).toBe(7)
    expect(view.state.selection.main.head).toBe(13)
  })

  it('transforms all ranges in a multi-selection in one transaction and preserves bounds', () => {
    const selection = EditorSelection.create([
      EditorSelection.range(0, 6),
      EditorSelection.range(10, 10),
      EditorSelection.range(16, 20),
    ])
    const view = createView('select id, name from users', selection)

    pressShortcut(view.contentDOM, 'u', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('SELECT id, name FROM users')
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 6],
      [10, 10],
      [16, 20],
    ])
  })

  it('keeps selection covering expanded unicode characters across multiple ranges', () => {
    const selection = EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(2, 5)])
    const view = createView('ß abc', selection)

    pressShortcut(view.contentDOM, 'u', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('SS ABC')
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 2],
      [3, 6],
    ])
  })

  it('reverts a multi-range conversion in a single undo step without merging with prior typing', () => {
    const view = createView('abc', { anchor: 3 })

    view.dispatch({
      changes: { from: 3, to: 3, insert: ' def' },
      selection: { anchor: 0, head: 7 },
      userEvent: 'input.type',
    })
    expect(view.state.doc.toString()).toBe('abc def')

    const split = EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)])
    view.dispatch({ selection: split })

    pressShortcut(view.contentDOM, 'u', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('ABC DEF')

    pressShortcut(view.contentDOM, 'l', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('abc def')

    pressUndo(view)
    expect(view.state.doc.toString()).toBe('ABC DEF')

    pressUndo(view)
    expect(view.state.doc.toString()).toBe('abc def')
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
      [0, 3],
      [4, 7],
    ])

    pressUndo(view)
    expect(view.state.doc.toString()).toBe('abc')
  })

  it('does not trigger when key events occur outside the focused editor', () => {
    const view = createView('SELECT FooBar', { anchor: 7, head: 13 })
    const outsideInput = document.createElement('input')
    document.body.appendChild(outsideInput)
    outsideInput.focus()

    pressShortcut(outsideInput, 'l', { ctrlKey: true, metaKey: true })
    expect(view.state.doc.toString()).toBe('SELECT FooBar')
  })

  it('does nothing when editor is readOnly', () => {
    const view = createView('SELECT FooBar', { anchor: 7, head: 13 }, [EditorState.readOnly.of(true)])
    const event = pressShortcut(view.contentDOM, 'l', { ctrlKey: true, metaKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(view.state.doc.toString()).toBe('SELECT FooBar')
  })
})
