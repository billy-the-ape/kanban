export interface SendTerminalInputOptions {
	appendNewline?: boolean;
	/**
	 * `paste` means the text is one insertion, not typing: the terminal wraps it in
	 * a bracketed-paste frame, and a request that has to go to the server says so
	 * with `paste` so the runtime frames it there instead. Either way, a multi-line
	 * prompt cannot be written as keystrokes, because a CLI on its prompt submits on
	 * every Enter inside it.
	 */
	mode?: "type" | "paste";
	preferTerminal?: boolean;
}
