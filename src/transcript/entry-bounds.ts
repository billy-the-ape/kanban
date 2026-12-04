import {
	type RuntimeTranscriptEntry,
	TRANSCRIPT_NOTICE_ENTRY_LIMIT,
	TRANSCRIPT_TEXT_ENTRY_LIMIT,
	TRANSCRIPT_TOOL_INPUT_LIMIT,
	TRANSCRIPT_TOOL_OUTPUT_LIMIT,
} from "../core/api-contract";

/**
 * AA-ACTIVITY: the per-entry bounds one transcript page promises.
 *
 * Both agents persist unbounded strings (a `read` of a large file, a diff, a
 * stack trace), and a page is rendered as selectable browser text, so the cut
 * has to happen server-side where the byte cost is paid once and is the same
 * for every client. Every cut is reported with its own `*Truncated` flag so the
 * browser can label it instead of silently showing half a tool result.
 */

export interface ClippedText {
	text: string;
	truncated: boolean;
}

/** Trims, collapses runs of whitespace, and cuts to `limit` with a flag. */
export function clipText(
	value: string | null | undefined,
	limit: number,
	collapseWhitespace = false,
): ClippedText | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = collapseWhitespace ? value.replace(/\s+/g, " ").trim() : value.trim();
	if (trimmed.length === 0) {
		return null;
	}
	if (trimmed.length <= limit) {
		return { text: trimmed, truncated: false };
	}
	return { text: trimmed.slice(0, limit), truncated: true };
}

/**
 * Whitespace-only trim with no length bound. Parsers use this and leave the
 * contract's caps to `applyTranscriptBounds`, which runs on the page that is
 * actually sent, so a long run is cut once instead of on every parsed record.
 */
export function entryText(value: string | null | undefined, collapseWhitespace = false): ClippedText | null {
	return clipText(value, Number.POSITIVE_INFINITY, collapseWhitespace);
}

/**
 * The argument keys each tool uses for "what this call is about", most
 * specific first. A command or path is worth reading on its own; a full payload
 * is not, and the full arguments are still one `Open terminal` away.
 */
const TOOL_INPUT_KEYS = [
	"command",
	"cmd",
	"path",
	"file_path",
	"filePath",
	"pattern",
	"query",
	"url",
	"description",
	"prompt",
	"skill",
	"session_id",
	"sessionId",
] as const;

/**
 * A one-line summary of a tool call's arguments. Falls back to the argument
 * names so a call is never described as running with no context at all.
 */
export function summarizeToolInput(args: unknown, limit: number = TRANSCRIPT_TOOL_INPUT_LIMIT): ClippedText | null {
	if (typeof args === "string") {
		return clipText(args, limit, true);
	}
	if (args === null || typeof args !== "object") {
		return null;
	}
	const record = args as Record<string, unknown>;
	for (const key of TOOL_INPUT_KEYS) {
		const value = record[key];
		if (typeof value === "string") {
			const clipped = clipText(value, limit, true);
			if (clipped) {
				return key === "command" || key === "cmd"
					? clipped
					: { text: `${key}: ${clipped.text}`, truncated: clipped.truncated };
			}
		}
	}
	const keys = Object.keys(record);
	if (keys.length === 0) {
		return null;
	}
	// Compact `k=v` pairs, values cut hard: this line is a label, not a dump.
	const pairs = keys
		.slice(0, 4)
		.map((key) => {
			const value = record[key];
			const rendered =
				typeof value === "string"
					? value
					: Array.isArray(value)
						? `[${value.length}]`
						: value === null || typeof value !== "object"
							? String(value)
							: "{…}";
			return `${key}=${rendered.slice(0, 60)}`;
		})
		.join(" ");
	return clipText(pairs, limit, true);
}

/** Turns tool output into displayable text: agents persist both strings and blocks. */
export function textFromContent(content: unknown): string | null {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return null;
	}
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
			continue;
		}
		if (block === null || typeof block !== "object") {
			continue;
		}
		const record = block as Record<string, unknown>;
		const value = record.text ?? record.output ?? record.content;
		if (typeof value === "string") {
			parts.push(value);
		} else if (Array.isArray(value)) {
			const nested = textFromContent(value);
			if (nested !== null) {
				parts.push(nested);
			}
		}
	}
	const joined = parts.filter((part) => part.trim().length > 0).join("\n");
	return joined.length > 0 ? joined : null;
}

/** Applies the contract's per-entry bounds and their truncation flags. */
export function applyTranscriptBounds(entry: RuntimeTranscriptEntry): RuntimeTranscriptEntry {
	if (entry.kind === "tool") {
		const input = clipText(entry.toolInput, TRANSCRIPT_TOOL_INPUT_LIMIT, true);
		const output = clipText(entry.toolOutput, TRANSCRIPT_TOOL_OUTPUT_LIMIT);
		return {
			...entry,
			text: null,
			textTruncated: false,
			toolInput: input?.text ?? null,
			toolInputTruncated: input?.truncated ?? false,
			toolOutput: output?.text ?? null,
			toolOutputTruncated: output?.truncated ?? false,
		};
	}
	const limit = entry.kind === "notice" ? TRANSCRIPT_NOTICE_ENTRY_LIMIT : TRANSCRIPT_TEXT_ENTRY_LIMIT;
	const text = clipText(entry.text, limit);
	return {
		...entry,
		text: text?.text ?? null,
		textTruncated: text?.truncated ?? false,
		toolName: null,
		toolCallId: null,
		toolInput: null,
		toolInputTruncated: false,
		toolOutput: null,
		toolOutputTruncated: false,
		toolStatus: null,
	};
}

export function isTranscriptEntryVisible(entry: RuntimeTranscriptEntry): boolean {
	if (entry.kind === "tool") {
		return entry.toolName !== null || entry.toolOutput !== null;
	}
	return entry.text !== null;
}
