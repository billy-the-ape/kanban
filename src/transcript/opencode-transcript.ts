import { type RuntimeTranscriptEntry, TRANSCRIPT_SCAN_RECORD_LIMIT } from "../core/api-contract";
import type { OpenCodeSessionExport } from "../terminal/opencode-integration";
import { type ClippedText, entryText, summarizeToolInput, textFromContent } from "./entry-bounds";

/**
 * AA-ACTIVITY: OpenCode's exported session is the transcript source for an
 * OpenCode card, and its part shapes are read from what the pinned release
 * (1.19.6) actually prints, captured against a real session:
 *
 * - `{ info, messages }`, where each message is `{ info, parts }` and messages
 *   arrive oldest first. `info.role` is `user` or `assistant`, and an assistant
 *   message owns `info.finish` plus `info.time.completed` (null while the turn
 *   is still running).
 * - Part `type` is one of `text`, `reasoning`, `tool`, `step-start`,
 *   `step-finish`, `patch`, `file`. Only the first three are activity a human
 *   reads; the step/patch parts are bookkeeping.
 * - A `tool` part is self-contained: `tool`, `callID` and a `state` record that
 *   is `{ status: "completed", input, metadata, output, time, title }` when the
 *   call finished and `{ status: "running" | "pending", input, … }` while it has
 *   not, so call and result are one entry rather than two rows.
 * - Every part carries its own `id` (`prt_…`), which is the stable entry id.
 */

export interface OpenCodeTranscriptPage {
	entries: RuntimeTranscriptEntry[];
	/** True when entries older than the readable window existed. */
	droppedRecords: boolean;
	/** The exported session id, which is what the card is bound to. */
	sessionId: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
	const value = record?.[key];
	return typeof value === "string" ? value : null;
}

function readNumber(record: Record<string, unknown> | null, key: string): number | null {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function baseEntry(args: {
	id: string;
	kind: RuntimeTranscriptEntry["kind"];
	ts: number | null;
	text?: ClippedText | null;
}): RuntimeTranscriptEntry {
	return {
		id: args.id,
		kind: args.kind,
		ts: args.ts,
		text: args.text?.text ?? null,
		textTruncated: args.text?.truncated ?? false,
		toolName: null,
		toolCallId: null,
		toolInput: null,
		toolInputTruncated: false,
		toolOutput: null,
		toolOutputTruncated: false,
		toolStatus: null,
	};
}

/** OpenCode's own status words, narrowed to what the contract promises. */
function toToolStatus(status: string | null): RuntimeTranscriptEntry["toolStatus"] {
	if (status === "completed") {
		return "completed";
	}
	if (status === "error" || status === "failed") {
		return "failed";
	}
	return "running";
}

function parseToolPart(part: Record<string, unknown>, fallbackId: string, ts: number | null): RuntimeTranscriptEntry {
	const state = asRecord(part.state);
	const status = toToolStatus(readString(state, "status"));
	const error = state && (readString(state, "error") ?? textFromContent(state.error));
	const output = entryText(error ?? textFromContent(state?.output) ?? readString(state, "title"));
	const input = summarizeToolInput(state?.input);
	return {
		...baseEntry({ id: readString(part, "id") ?? fallbackId, kind: "tool", ts }),
		toolName: readString(part, "tool"),
		toolCallId: readString(part, "callID"),
		toolInput: input?.text ?? null,
		toolInputTruncated: input?.truncated ?? false,
		toolOutput: output?.text ?? null,
		toolOutputTruncated: output?.truncated ?? false,
		// A tool part that never reported a result is genuinely still running:
		// OpenCode keeps the part and rewrites its state when the call lands.
		toolStatus: status,
	};
}

function parseTextPart(
	part: Record<string, unknown>,
	fallbackId: string,
	ts: number | null,
	role: string | null,
): RuntimeTranscriptEntry | null {
	// Injected/synthetic text is what OpenCode hands the model, not what the
	// human typed or the agent said, so it is not part of the transcript.
	if (part.synthetic === true || part.ignored === true) {
		return null;
	}
	const text = entryText(readString(part, "text"));
	if (!text) {
		return null;
	}
	const kind: RuntimeTranscriptEntry["kind"] =
		role === "user" ? "user" : role === "assistant" ? "assistant" : "notice";
	return baseEntry({ id: readString(part, "id") ?? fallbackId, kind, ts, text });
}

function parseMessage(message: unknown, index: number): RuntimeTranscriptEntry[] {
	const record = asRecord(message);
	if (!record) {
		return [];
	}
	const info = asRecord(record.info);
	const role = readString(info, "role");
	const messageId = readString(info, "id");
	const ts = readNumber(asRecord(info?.time), "created");
	const entries: RuntimeTranscriptEntry[] = [];
	const parts = Array.isArray(record.parts) ? record.parts : [];
	parts.forEach((rawPart, partIndex) => {
		const part = asRecord(rawPart);
		if (!part) {
			return;
		}
		const partTs = readNumber(asRecord(part.time), "start") ?? readNumber(asRecord(part.time), "created") ?? ts;
		const fallbackId = messageId ? `${messageId}:${partIndex}` : `oc-${index}-${partIndex}`;
		const type = readString(part, "type");
		if (type === "tool") {
			entries.push(parseToolPart(part, fallbackId, partTs));
			return;
		}
		if (type === "reasoning") {
			const text = entryText(readString(part, "text"));
			if (text) {
				entries.push(
					baseEntry({ id: readString(part, "id") ?? `${fallbackId}:r`, kind: "thinking", ts: partTs, text }),
				);
			}
			return;
		}
		if (type === "compaction") {
			entries.push(
				baseEntry({
					id: readString(part, "id") ?? `${fallbackId}:c`,
					kind: "notice",
					ts: partTs,
					text: entryText(
						"OpenCode compacted the conversation here, so earlier context reached the model as a summary.",
					),
				}),
			);
			return;
		}
		if (type === "text") {
			const entry = parseTextPart(part, fallbackId, partTs, role);
			if (entry) {
				entries.push(entry);
			}
		}
		// `step-start`, `step-finish`, `patch` and `file` are OpenCode's own
		// accounting, not something a reader of the run is looking for.
	});
	return entries;
}

/**
 * Turns one `opencode export` payload into ascending transcript entries. The
 * caller has already bounded the payload's bytes; this bounds the entry count so
 * one huge session cannot turn into an unbounded page.
 */
export function parseOpenCodeExport(
	sessionExport: OpenCodeSessionExport | null,
	options: { maxRecords?: number } = {},
): OpenCodeTranscriptPage {
	const maxRecords = options.maxRecords ?? TRANSCRIPT_SCAN_RECORD_LIMIT;
	const payload = sessionExport?.payload ?? null;
	if (!payload) {
		return { entries: [], droppedRecords: false, sessionId: null };
	}
	const info = asRecord(payload.info);
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	let entries: RuntimeTranscriptEntry[] = [];
	messages.forEach((message, index) => {
		entries.push(...parseMessage(message, index));
	});
	const droppedRecords = entries.length > maxRecords;
	if (droppedRecords) {
		entries = entries.slice(entries.length - maxRecords);
	}
	return { entries, droppedRecords, sessionId: readString(info, "id") };
}
