import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A list input that keeps the operator's raw text while they type.
 *
 * The committed shape is a list and the field renders it joined (`run dev`, `a, b`), so
 * parsing on every keystroke eats the separator that proves the next character belongs to a
 * new part: `run` + space parses back to `run`, and typing `run dev` produces `rundev`. Such
 * a field is only usable by pasting. The text therefore lives in local state and the list is
 * parsed where it costs nothing — when the field is left, and before anything is saved.
 *
 * `isCommitted` carries the tri-state the caller cares about: an *explicit* empty list is a
 * choice (`npm` with no arguments is not the same as inheriting the project's arguments),
 * while clearing a field that only ever inherited something is not a choice at all and must
 * not silently create an override.
 */
export function usePreviewListField(input: {
	/** The committed list, or `null` when the field inherits or holds nothing yet. */
	value: string[] | null;
	/** How a committed list renders into the field. */
	format: (parts: string[]) => string;
	/** How raw text becomes a list. */
	parse: (text: string) => string[];
	/** Stores a parsed list. */
	commit: (parts: string[]) => void;
	isCommitted: boolean;
}): {
	value: string;
	onValueChange: (text: string) => void;
	onBlur: () => void;
	/**
	 * The parsed text if it differs from what is committed, otherwise `null`. A save asks
	 * this directly, because an operator who never left the field still meant what they typed.
	 */
	pendingParts: () => string[] | null;
} {
	const { format, parse, commit, isCommitted } = input;
	const [text, setText] = useState(() => (input.value === null ? "" : format(input.value)));

	// Latest-callback refs, so callers can pass inline `format`/`parse`/`commit` without
	// re-running the sync effect below on every render.
	const textRef = useRef(text);
	const valueRef = useRef(input.value);
	const formatRef = useRef(format);
	const parseRef = useRef(parse);
	const commitRef = useRef(commit);
	valueRef.current = input.value;
	formatRef.current = format;
	parseRef.current = parse;
	commitRef.current = commit;

	// Only the committed *content* identifies the field's state; the array is a fresh object
	// on most renders, and comparing it would re-sync (throwing away half-typed text) forever.
	const serialized = input.value === null ? null : JSON.stringify(input.value);
	const syncedRef = useRef(serialized);

	useEffect(() => {
		if (syncedRef.current === serialized) {
			return;
		}
		// Something outside this input changed the value — a save response, Reset to
		// defaults, "Use default", or a task switch — so the text follows it.
		syncedRef.current = serialized;
		const next = valueRef.current === null ? "" : formatRef.current(valueRef.current);
		textRef.current = next;
		setText(next);
	}, [serialized]);

	const pendingParts = useCallback((): string[] | null => {
		const raw = textRef.current;
		const committed = valueRef.current;
		if (raw === (committed === null ? "" : formatRef.current(committed))) {
			return null;
		}
		if (raw.trim().length === 0 && committed === null && !isCommitted) {
			// Nothing typed into a field that only ever inherited: leave it inherited.
			return null;
		}
		return parseRef.current(raw);
	}, [isCommitted]);

	const onBlur = useCallback(() => {
		const parts = pendingParts();
		if (parts !== null) {
			commitRef.current(parts);
		}
	}, [pendingParts]);

	return {
		value: text,
		onValueChange: (next: string) => {
			textRef.current = next;
			setText(next);
		},
		onBlur,
		pendingParts,
	};
}
