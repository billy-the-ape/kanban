import { open } from "node:fs/promises";
import {
	type RuntimeTranscriptEntry,
	TRANSCRIPT_SCAN_BYTE_LIMIT,
	TRANSCRIPT_SCAN_RECORD_LIMIT,
} from "../core/api-contract";
import { type ClippedText, entryText, summarizeToolInput, textFromContent } from "./entry-bounds";
import { readTailLines } from "./tail-reader";

/**
 * AA-ACTIVITY: Pi's session JSONL is the transcript source for a Pi card.
 *
 * Every record shape below is read from Pi's own published types
 * (`SessionEntry` in `dist/core/session-manager.d.ts`, `ToolResultMessage` in
 * `@earendil-works/pi-ai`), not guessed from one file:
 *
 * - `message` records carry `user` / `assistant` / `toolResult` / `system` /
 *   `bashExecution` / `custom` / `branchSummary` / `compactionSummary` roles.
 * - An assistant record's content is an ordered block list: `thinking`, `text`
 *   and `toolCall` (`{ id, name, arguments }`), and one record can hold several
 *   tool calls, which is why entry ids carry a block index.
 * - A `toolResult` record links back with `toolCallId` and owns `isError`, so
 *   the call and its result collapse into one entry instead of two rows.
 * - `compaction` and `model_change` records are real events in a long run, and
 *   a reader who sees the model change needs to know why the reasoning shifts.
 *
 * `system` records are Pi's rendered prompt (a large dump Kanban itself
 * composed) and `compactionSummary` is the injected twin of a `compaction`
 * record, so both are skipped rather than shown twice.
 */

export interface PiTranscriptPage {
	/** Ascending (oldest first), with the agent's own stable ids. */
	entries: RuntimeTranscriptEntry[];
	/** True when records older than the readable window existed. */
	droppedRecords: boolean;
	/** Pi's session id from the file header, when the header survived. */
	sessionId: string | null;
}

interface PiRecordEnvelope {
	type?: string;
	id?: string;
	timestamp?: string;
	message?: unknown;
	provider?: string;
	modelId?: string;
	[key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	return typeof value === "string" ? value : null;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | null {
	const value = record[key];
	return typeof value === "boolean" ? value : null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Pi writes ISO strings on the envelope and epoch ms inside some messages. */
function readTimestamp(envelope: PiRecordEnvelope, message: Record<string, unknown> | null): number | null {
	const iso = envelope.timestamp;
	if (typeof iso === "string") {
		const parsed = Date.parse(iso);
		if (!Number.isNaN(parsed)) {
			return parsed;
		}
	}
	return message ? readNumber(message, "timestamp") : null;
}

function baseEntry(
	id: string,
	kind: RuntimeTranscriptEntry["kind"],
	ts: number | null,
	text: ClippedText | null,
): RuntimeTranscriptEntry {
	return {
		id,
		kind,
		ts,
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

function toolEntry(args: {
	id: string;
	ts: number | null;
	toolName: string | null;
	toolCallId: string | null;
	input: ClippedText | null;
	status: RuntimeTranscriptEntry["toolStatus"];
}): RuntimeTranscriptEntry {
	return {
		...baseEntry(args.id, "tool", args.ts, null),
		toolName: args.toolName,
		toolCallId: args.toolCallId,
		toolInput: args.input?.text ?? null,
		toolInputTruncated: args.input?.truncated ?? false,
		toolStatus: args.status,
	};
}

function pushMessageEntry(
	entries: RuntimeTranscriptEntry[],
	pending: Map<string, RuntimeTranscriptEntry>,
	recordId: string,
	blockIndex: number,
	envelope: PiRecordEnvelope,
	message: Record<string, unknown>,
	block: Record<string, unknown>,
): void {
	const ts = readTimestamp(envelope, message);
	const blockType = readString(block, "type");
	if (blockType === "text") {
		const text = entryText(readString(block, "text"));
		if (text) {
			entries.push(baseEntry(`${recordId}:t${blockIndex}`, messageRoleKind(message), ts, text));
		}
		return;
	}
	if (blockType === "thinking") {
		const text = entryText(readString(block, "thinking"));
		if (text) {
			entries.push(baseEntry(`${recordId}:h${blockIndex}`, "thinking", ts, text));
		}
		return;
	}
	if (blockType === "toolCall") {
		const toolCallId = readString(block, "id");
		const entry = toolEntry({
			id: `${recordId}:c${blockIndex}`,
			ts,
			toolName: readString(block, "name"),
			toolCallId,
			input: summarizeToolInput(block.arguments),
			status: "running",
		});
		entries.push(entry);
		// A tool result arrives as its own record and closes this one. Results
		// outside the read window simply leave the call as it was last seen,
		// which is what "running" means here.
		if (toolCallId !== null) {
			pending.set(toolCallId, entry);
		}
	}
}

function messageRoleKind(message: Record<string, unknown>): RuntimeTranscriptEntry["kind"] {
	return readString(message, "role") === "user" ? "user" : "assistant";
}

function parseMessageRecord(
	entries: RuntimeTranscriptEntry[],
	pending: Map<string, RuntimeTranscriptEntry>,
	envelope: PiRecordEnvelope,
): void {
	const message = asRecord(envelope.message);
	if (!message) {
		return;
	}
	const recordId = envelope.id ?? `pi-${entries.length}`;
	const ts = readTimestamp(envelope, message);
	const role = readString(message, "role");

	if (role === "toolResult") {
		const toolCallId = readString(message, "toolCallId");
		const failed = readBoolean(message, "isError") === true;
		const output = entryText(textFromContent(message.content));
		const target = toolCallId ? pending.get(toolCallId) : undefined;
		if (target) {
			// Close the call this result belongs to rather than appending a second
			// row, so a page shows one line per tool call like the agent experienced it.
			target.toolOutput = output?.text ?? target.toolOutput;
			target.toolOutputTruncated = output?.truncated ?? target.toolOutputTruncated;
			target.toolStatus = failed ? "failed" : "completed";
			pending.delete(toolCallId ?? "");
			return;
		}
		entries.push({
			...toolEntry({
				id: recordId,
				ts,
				toolName: readString(message, "toolName"),
				toolCallId,
				input: null,
				status: failed ? "failed" : "completed",
			}),
			toolOutput: output?.text ?? null,
			toolOutputTruncated: output?.truncated ?? false,
		});
		return;
	}

	if (role === "bashExecution") {
		const command = readString(message, "command");
		const output = entryText(textFromContent(message.output));
		const cancelled = readBoolean(message, "cancelled") === true;
		const exitCode = readNumber(message, "exitCode");
		entries.push({
			...toolEntry({
				id: recordId,
				ts,
				toolName: "bash",
				toolCallId: null,
				input: summarizeToolInput(command),
				status: cancelled ? "failed" : exitCode !== null && exitCode !== 0 ? "failed" : "completed",
			}),
			toolOutput: output?.text ?? null,
			toolOutputTruncated: output?.truncated ?? false,
		});
		return;
	}

	if (role === "custom") {
		// Injected extension text only reaches the model when Pi marks it visible,
		// and then a human reading the run should know it happened.
		if (readBoolean(message, "display") === true) {
			const text = entryText(textFromContent(message.content));
			if (text) {
				entries.push(baseEntry(recordId, "notice", ts, text));
			}
		}
		return;
	}

	if (role === "user" || role === "assistant") {
		const content = message.content;
		if (typeof content === "string") {
			const text = entryText(content);
			if (text) {
				entries.push(baseEntry(recordId, role, ts, text));
			}
			return;
		}
		if (!Array.isArray(content)) {
			return;
		}
		content.forEach((raw, index) => {
			const block = asRecord(raw);
			if (block) {
				pushMessageEntry(entries, pending, recordId, index, envelope, message, block);
			}
		});
		return;
	}

	// `system` is Pi's rendered prompt and `compactionSummary` / `branchSummary`
	// are the model-facing twins of the `compaction` / `branch_summary` records.
}

function parseRecord(
	entries: RuntimeTranscriptEntry[],
	pending: Map<string, RuntimeTranscriptEntry>,
	line: string,
): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		// A partially written final line (the agent is mid-turn) is not an error.
		return;
	}
	const envelope = asRecord(parsed) as PiRecordEnvelope | null;
	if (!envelope) {
		return;
	}
	switch (envelope.type) {
		case "message":
			parseMessageRecord(entries, pending, envelope);
			return;
		case "model_change": {
			const model = [readString(envelope, "provider"), readString(envelope, "modelId")].filter(Boolean).join("/");
			entries.push(
				baseEntry(
					`${envelope.id ?? entries.length}:model`,
					"notice",
					readTimestamp(envelope, null),
					entryText(model ? `Pi switched the model to ${model}.` : "Pi changed the model."),
				),
			);
			return;
		}
		case "compaction":
			entries.push(
				baseEntry(
					`${envelope.id ?? entries.length}:compact`,
					"notice",
					readTimestamp(envelope, null),
					entryText("Pi compacted the conversation here, so earlier context reached the model as a summary."),
				),
			);
			return;
		default:
			// `session` headers, usage, labels and extension entries are not
			// activity a human reads through.
			return;
	}
}

/** Parses one window of Pi's session JSONL into ascending transcript entries. */
export function parsePiSessionLines(
	lines: readonly string[],
	options: { droppedRecords?: boolean } = {},
): PiTranscriptPage {
	const entries: RuntimeTranscriptEntry[] = [];
	// Only calls that have not reported a result yet need to stay addressable.
	const pending = new Map<string, RuntimeTranscriptEntry>();
	for (const line of lines) {
		if (line.trim().length > 0) {
			parseRecord(entries, pending, line);
		}
	}
	return {
		entries,
		droppedRecords: options.droppedRecords === true,
		sessionId: null,
	};
}

export interface ReadPiTranscriptInput {
	sessionFile: string;
	maxBytes?: number;
	maxRecords?: number;
}

/**
 * Reads the recent tail of a Pi session file. A run that has been going for
 * hours writes a file no request should size itself to, so the read is bounded
 * by both bytes and records and reports that older records exist.
 */
export async function readPiTranscript(input: ReadPiTranscriptInput): Promise<PiTranscriptPage> {
	const maxRecords = input.maxRecords ?? TRANSCRIPT_SCAN_RECORD_LIMIT;
	const tail = await readTailLines({
		path: input.sessionFile,
		maxBytes: input.maxBytes ?? TRANSCRIPT_SCAN_BYTE_LIMIT,
		maxLines: maxRecords,
	});
	// The file header is skipped by the parser itself, so the whole window can be
	// handed over without splicing it out first.
	const page = parsePiSessionLines(tail.lines, { droppedRecords: tail.droppedPrefix || tail.droppedLines });
	return { ...page, sessionId: await readPiSessionId(input.sessionFile) };
}

/**
 * Only the header line is read for the session id: the id is what proves the
 * file belongs to this card, and a multi-megabyte history must not be loaded to
 * learn it.
 */
export async function readPiSessionId(sessionFile: string): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(sessionFile, "r");
		const buffer = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const raw = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0] ?? "";
		const parsed = asRecord(JSON.parse(raw));
		return parsed ? readString(parsed, "id") : null;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}
