/**
 * The bracketed-paste frame a terminal application asks for when pasted text has
 * to arrive as one insertion instead of as keystrokes.
 *
 * A CLI sitting on its input prompt submits on every Enter it receives, so
 * writing a multi-line prompt raw runs its first line as a whole turn and types
 * the rest into the next one. That is why Kanban pastes a composed prompt rather
 * than types it, and why a write that is meant as a paste says so (see
 * `sendTaskSessionInput` in `src/trpc/runtime-api.ts`). The frame itself is two
 * escape sequences the app opts into with DECSET 2004, which every agent Kanban
 * drives does; without the frame the alternative is exactly the split-turn
 * behaviour the frame exists to prevent.
 *
 * The pasted text is stripped of terminal control characters on the way in: text
 * that could emit the paste-end sequence would close its own frame and have
 * everything after it delivered as keystrokes, and review feedback an untrusted
 * PR author wrote is exactly the kind of text that must not reach a terminal that
 * way.
 */

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * Keep printable Unicode, tabs, and line breaks, and drop everything a terminal
 * could read as a control action rather than as text.
 */
export function stripTerminalControlCharacters(text: string): string {
	return Array.from(text)
		.filter((character) => {
			const code = character.charCodeAt(0);
			return code === 9 || code === 10 || (code >= 32 && code !== 127 && (code < 128 || code > 159));
		})
		.join("");
}

/** The stripped text wrapped as one paste, ready to hand to a PTY. */
export function buildBracketedPasteFrame(text: string): string {
	return `${BRACKETED_PASTE_START}${stripTerminalControlCharacters(text)}${BRACKETED_PASTE_END}`;
}
