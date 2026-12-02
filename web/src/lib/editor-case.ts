import { EditorSelection, type Extension, Prec } from '@codemirror/state'
import { type EditorView, keymap } from '@codemirror/view'

export type CaseTransform = 'lower' | 'upper'

export function transformSelectionCase(view: EditorView, mode: CaseTransform): boolean {
  const { state } = view
  if (state.readOnly) return false

  const hasSelection = state.selection.ranges.some((range) => !range.empty)
  if (!hasSelection) return false

  const tr = state.changeByRange((range) => {
    if (range.empty) return { range }
    const original = state.sliceDoc(range.from, range.to)
    const transformed = mode === 'lower' ? original.toLowerCase() : original.toUpperCase()
    if (transformed === original) return { range }

    const end = range.from + transformed.length
    const nextRange =
      range.anchor <= range.head ? EditorSelection.range(range.from, end) : EditorSelection.range(end, range.from)

    return {
      changes: { from: range.from, to: range.to, insert: transformed },
      range: nextRange,
    }
  })

  if (tr.changes.empty) return true

  view.dispatch({
    ...tr,
    userEvent: 'input.case',
  })
  return true
}

export const caseShortcutExtension: Extension = Prec.highest(
  keymap.of([
    {
      key: 'Ctrl-Cmd-l',
      run: (view) => transformSelectionCase(view, 'lower'),
    },
    {
      key: 'Ctrl-Cmd-u',
      run: (view) => transformSelectionCase(view, 'upper'),
    },
  ])
)
