import { historyKeymap, standardKeymap } from '@codemirror/commands';
import type { Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { backspace, deleteForward, deleteWordBackward, deleteWordForward, newLine } from './blocks';
import {
  characterLeft,
  characterRight,
  selectCharacterLeft,
  selectCharacterRight,
  selectWordLeft,
  selectWordRight,
  wordLeft,
  wordRight,
} from './caret';
import { toggleBold, toggleCode, toggleItalic } from './format';
import { indentItem, outdentItem } from './listIndent';

/**
 * The message box's keys.
 *
 * Not the library's default keymap: its Cmd+I and Cmd+Enter select and insert
 * lines. Tab is bound only for lists and declines everywhere else, so the
 * keyboard can still leave the box. Moving and deleting go over the markers
 * that are not shown, and decline where there are none.
 */
export const composerKeys: Extension = keymap.of([
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-e', run: toggleCode },
  { key: 'Shift-Enter', run: newLine },
  { key: 'Tab', run: indentItem, shift: outdentItem },
  { key: 'Backspace', run: backspace, shift: backspace },
  { key: 'Delete', run: deleteForward },
  { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: deleteWordBackward },
  { key: 'Mod-Delete', mac: 'Alt-Delete', run: deleteWordForward },
  { key: 'ArrowLeft', run: characterLeft, shift: selectCharacterLeft },
  { key: 'ArrowRight', run: characterRight, shift: selectCharacterRight },
  { key: 'Mod-ArrowLeft', mac: 'Alt-ArrowLeft', run: wordLeft, shift: selectWordLeft },
  { key: 'Mod-ArrowRight', mac: 'Alt-ArrowRight', run: wordRight, shift: selectWordRight },
  // The same four on a Mac's Emacs-style keys.
  { mac: 'Ctrl-b', run: characterLeft, shift: selectCharacterLeft },
  { mac: 'Ctrl-f', run: characterRight, shift: selectCharacterRight },
  { mac: 'Ctrl-h', run: backspace },
  { mac: 'Ctrl-d', run: deleteForward },
  ...historyKeymap,
  ...standardKeymap,
]);
