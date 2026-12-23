import { stripVTControlCharacters } from 'node:util';

/**
 * Characters that act on a terminal, or on the order text is read in, instead
 * of being shown: escape sequences start with one, and a bidirectional mark can
 * make a command read as another. The joiners emoji are built with stay.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const JOINERS = new Set(['\u200c', '\u200d']);

/**
 * One line of somebody else's text, as it may be written to the terminal.
 *
 * The person decides what runs on their machine by reading it there, so what a
 * server, bot, or agent wrote must not be able to move the cursor and replace
 * it. Such characters are spelled out, not dropped: that they are there is worth
 * seeing.
 */
export function terminalLine(text: string): string {
  return text.replace(UNSEEN, (char) =>
    JOINERS.has(char) ? char : `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}

/** Text of more than one line, with its line breaks and tabs kept. */
export function terminalLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.split('\t').map(terminalLine).join('\t'));
}

/** A program's own output, without its colors. */
export function terminalOutput(text: string): string {
  return terminalLines(stripVTControlCharacters(text)).join('\n');
}
