import { EditorSelection, EditorState, type SelectionRange } from '@codemirror/state';
import { Direction, type Command, type EditorView } from '@codemirror/view';
import { rowAt, shownText } from './drawing';

/** Moving through a draft whose markers are not shown. */

type Step = (view: EditorView, range: SelectionRange, forward: boolean) => SelectionRange;
const byCharacter: Step = (view, range, forward) => view.moveByChar(range, forward);
const byWord: Step = (view, range, forward) => view.moveByGroup(range, forward);

/** Moves until the caret has visibly moved, so no press seems to do nothing. */
function move(step: Step, left: boolean, extend: boolean): Command {
  return (view) => {
    const { main } = view.state.selection;
    if (!main.empty && !extend) return false;
    const forward = left !== (view.textDirectionAt(main.head) === Direction.LTR);
    let range: SelectionRange = main;
    let crossed = '';
    do {
      const next = step(view, range, forward);
      if (next.head === range.head) break;
      range = next;
      crossed = shownText(view.state, main.head, range.head);
    } while (step === byWord ? /^[ \t]*$/.test(crossed) : crossed === '');
    if (crossed === '') return false;
    // Reversing a selection back onto hidden markers must collapse it, or a
    // visually empty selection would still hold the markers and swallow keys.
    const selection = extend
      ? shownText(view.state, main.anchor, range.head) === ''
        ? EditorSelection.cursor(main.anchor)
        : EditorSelection.range(
            main.anchor,
            range.head,
            range.goalColumn,
            range.bidiLevel ?? undefined,
          )
      : range;
    view.dispatch({
      selection,
      scrollIntoView: true,
      userEvent: 'select',
    });
    return true;
  };
}

export const characterLeft = move(byCharacter, true, false);
export const characterRight = move(byCharacter, false, false);
export const selectCharacterLeft = move(byCharacter, true, true);
export const selectCharacterRight = move(byCharacter, false, true);
export const wordLeft = move(byWord, true, false);
export const wordRight = move(byWord, false, false);
export const selectWordLeft = move(byWord, true, true);
export const selectWordRight = move(byWord, false, true);

/** The caret has no place before a bullet: a letter there would undo it. */
export const afterPrefix = EditorState.transactionFilter.of((transaction) => {
  if (transaction.selection === undefined || transaction.docChanged) return transaction;
  const { anchor, head, empty } = transaction.newSelection.main;
  const { doc } = transaction.startState;
  const { prefix } = rowAt(transaction.startState, head);
  if (prefix === null || head >= prefix.to) return transaction;
  const sameLine = anchor >= prefix.to && anchor <= doc.lineAt(head).to;
  if (!empty && !sameLine) return transaction;
  return [
    transaction,
    { selection: { anchor: empty ? prefix.to : anchor, head: prefix.to }, sequential: true },
  ];
});
