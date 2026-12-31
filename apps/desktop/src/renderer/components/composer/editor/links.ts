import { EditorView } from '@codemirror/view';
import { pairsOf, shownText } from './drawing';
import { nodeAround } from './tree';

const ADDRESS = /^(?:https?:\/\/|mailto:)\S+$/;

/**
 * An address pasted over the words of a link becomes the link's address. As
 * ordinary text it would hide the old one behind it, and the link would go
 * somewhere other than it says. Over other words, the library makes a link.
 */
export const pasteAddress = EditorView.domEventHandlers({
  paste: (event, view) => {
    const { state } = view;
    const { from, to, empty } = state.selection.main;
    const address = event.clipboardData?.getData('text/plain').trim() ?? '';
    if (empty || !ADDRESS.test(address) || shownText(state, from, to) === '') return false;
    // Keyboard selection over hidden markers can include `[` or `](url)`.
    const link = pairsOf(state).find(
      (pair) => pair.name === 'Link' && from >= pair.from && to <= pair.to,
    );
    if (link === undefined) return false;
    const url = nodeAround(state, link.start, link.start, -1, ({ name }) => name === 'Link');
    const old = url?.getChild('URL') ?? null;
    if (old === null) return false;
    view.dispatch({
      changes: { from: old.from, to: old.to, insert: address },
      userEvent: 'input.format',
    });
    return true;
  },
});
