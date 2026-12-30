// AA-ACTIVITY: parses Mistral Vibe session history into normalized transcript
// entries for the Activity page and diagnostics export.
//
// Two layouts are supported:
//
// - **Unified** (Vibe 3.2.9+): the session root holds `meta.json`, `CURRENT`,
//   `generations/<n>/` (checkpoint + manifest), and `journal/*.jsonl`.
//   The journal is an append-only log of records with `sequence`, `type`, and
//   `payload`. Record types include:
//   - `command_reserved` / `core_input`: user input (the human's message)
//   - `projection_delta`: display projection entries (user/assistant messages,
//     tool effects with input/output)
//   - `action_intent` / `action_result`: tool call intents and results
//   - `compaction`: conversation compaction boundary
//
// - **Legacy** (`session_*` prefix): `meta.json` + `messages.jsonl` (append-only
//   JSONL of message records with role, content, tool calls, etc).
//
// The parser distinguishes raw journal content from the normalized display
// projection. Partially written final lines and unknown record versions are
// reported, not silently dropped.
import { readFile } from "node:fs/promises";
import type { RuntimeTranscriptEntry } from "../core/api-contract";
import { entryText, summarizeToolInput, textFromContent } from "./entry-bounds";
import type { VibeResolvedSession } from "./vibe-session-resolver";

export interface VibeTranscriptPage {
	entries: RuntimeTranscriptEntry[];
	/** True when records older than the readable window existed. */
	droppedRecords: boolean;
	/** The session id from the session metadata. */
	sessionId: string | null;
	/** Warnings about unreadable records, unknown versions, truncation. */
	warnings: string[];
	/** Number of records read. */
	recordCount: number;
	/** Number of records omitted (outside read window or unparseable). */
	omittedRecords: number;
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

function baseEntry(
	id: string,
	kind: RuntimeTranscriptEntry["kind"],
	ts: number | null,
	text: ReturnType<typeof entryText> | null,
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
	input: ReturnType<typeof summarizeToolInput> | null;
	status: RuntimeTranscriptEntry["toolStatus"];
	output?: ReturnType<typeof entryText> | null;
}): RuntimeTranscriptEntry {
	return {
		...baseEntry(args.id, "tool", args.ts, null),
		toolName: args.toolName,
		toolCallId: args.toolCallId,
		toolInput: args.input?.text ?? null,
		toolInputTruncated: args.input?.truncated ?? false,
		toolOutput: args.output?.text ?? null,
		toolOutputTruncated: args.output?.truncated ?? false,
		toolStatus: args.status,
	};
}

/**
 * Parses one JSONL line from a Vibe journal or messages file.
 * Returns the parsed record or null if unparseable.
 */
function parseJsonLine(line: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(line);
		return asRecord(parsed);
	} catch {
		return null;
	}
}

/**
 * Extracts a timestamp from a Vibe record. Vibe uses epoch ms in most places.
 */
function readTimestamp(record: Record<string, unknown>): number | null {
	// Direct epoch ms fields
	const direct = readNumber(record, "createdAt") ?? readNumber(record, "timestamp") ?? readNumber(record, "time");
	if (direct !== null) {
		return direct;
	}
	// Nested time object
	const timeObj = asRecord(record.time);
	if (timeObj) {
		return readNumber(timeObj, "created") ?? readNumber(timeObj, "start") ?? readNumber(timeObj, "completed");
	}
	// ISO string
	const iso = readString(record, "timestamp") ?? readString(record, "createdAt") ?? readString(record, "start_time");
	if (iso) {
		const parsed = Date.parse(iso);
		if (!Number.isNaN(parsed)) {
			return parsed;
		}
	}
	return null;
}

/**
 * Parses a unified journal record into transcript entries.
 * Handles: command_reserved, core_input, projection_delta, action_intent,
 * action_result, compaction.
 */
function parseUnifiedJournalRecord(
	entries: RuntimeTranscriptEntry[],
	pendingTools: Map<string, RuntimeTranscriptEntry>,
	record: Record<string, unknown>,
	warnings: string[],
): void {
	const seq = readNumber(record, "sequence");
	const type = readString(record, "type");
	const payload = asRecord(record.payload);
	if (!payload) {
		return;
	}

	const recordId = seq !== null ? `vibe-j${seq}` : `vibe-j-${entries.length}`;

	switch (type) {
		case "command_reserved": {
			// The human's input message.
			const params = asRecord(payload.params);
			const message = params?.message;
			if (Array.isArray(message)) {
				for (let i = 0; i < message.length; i += 1) {
					const block = asRecord(message[i]);
					const text = entryText(readString(block, "text"));
					if (text) {
						entries.push(baseEntry(`${recordId}:msg${i}`, "user", readTimestamp(record), text));
					}
				}
			}
			return;
		}

		case "core_input": {
			// Core input records carry the user's message content.
			const messages = payload.messages;
			if (Array.isArray(messages)) {
				for (let i = 0; i < messages.length; i += 1) {
					const msg = asRecord(messages[i]);
					if (!msg) {
						continue;
					}
					const role = readString(msg, "role") ?? "user";
					const content = msg.content;
					if (typeof content === "string") {
						const text = entryText(content);
						if (text) {
							entries.push(
								baseEntry(
									`${recordId}:core${i}`,
									role === "user" ? "user" : "assistant",
									readTimestamp(record),
									text,
								),
							);
						}
					} else if (Array.isArray(content)) {
						for (let j = 0; j < content.length; j += 1) {
							const block = asRecord(content[j]);
							if (!block) {
								continue;
							}
							const text = entryText(readString(block, "text") ?? textFromContent(block.content));
							if (text) {
								entries.push(
									baseEntry(
										`${recordId}:core${i}:${j}`,
										role === "user" ? "user" : "assistant",
										readTimestamp(record),
										text,
									),
								);
							}
						}
					}
				}
			}
			return;
		}

		case "projection_delta": {
			// Display projection entries: user/assistant messages, tool effects.
			const delta = payload.delta;
			if (!Array.isArray(delta)) {
				return;
			}
			for (let i = 0; i < delta.length; i += 1) {
				const op = asRecord(delta[i]);
				if (!op) {
					continue;
				}
				const entry = asRecord(op.entry);
				if (!entry) {
					continue;
				}
				const entryType = readString(entry, "type");
				const entryId = readString(entry, "id") ?? `${recordId}:delta${i}`;
				const ts = readNumber(entry, "createdAt") ?? readNumber(entry, "updatedAt") ?? readTimestamp(record);

				if (entryType === "message") {
					// A message entry in the projection.
					const role = readString(entry, "role") ?? "assistant";
					const content = entry.content;
					if (Array.isArray(content)) {
						for (let j = 0; j < content.length; j += 1) {
							const block = asRecord(content[j]);
							const text = entryText(readString(block, "text"));
							if (text) {
								entries.push(baseEntry(`${entryId}:c${j}`, role === "user" ? "user" : "assistant", ts, text));
							}
						}
					} else if (typeof content === "string") {
						const text = entryText(content);
						if (text) {
							entries.push(baseEntry(entryId, role === "user" ? "user" : "assistant", ts, text));
						}
					}
					return;
				}

				if (entryType === "effect") {
					// A tool effect: call + result collapsed into one entry.
					const toolCallId = readString(entry, "toolCallId");
					const toolName = readString(entry, "toolName") ?? readString(entry, "title");
					const state = asRecord(entry.state);
					const status = readString(state, "status");
					const input = asRecord(entry.input);
					const outputText = readString(state, "outputText") ?? textFromContent(state?.output);

					let toolStatus: RuntimeTranscriptEntry["toolStatus"] = "running";
					if (status === "completed" || status === "settled") {
						toolStatus = "completed";
					} else if (status === "failed" || status === "error") {
						toolStatus = "failed";
					}

					const entry2 = toolEntry({
						id: entryId,
						ts,
						toolName,
						toolCallId,
						input: summarizeToolInput(input),
						status: toolStatus,
						output: entryText(outputText),
					});
					entries.push(entry2);
					if (toolCallId) {
						pendingTools.set(toolCallId, entry2);
					}
					return;
				}
			}
			return;
		}

		case "action_intent": {
			// Tool call intent (the agent decided to call a tool).
			const request = asRecord(payload.request);
			const input = request?.input;
			const actionId = readString(payload, "action_id");
			const kind = readString(payload, "kind");
			if (kind === "tool" || kind === "bash" || kind === "hook") {
				const toolName = readString(request, "tool") ?? readString(request, "name") ?? kind;
				const toolCallId = actionId;
				const entry = toolEntry({
					id: `${recordId}:intent`,
					ts: readTimestamp(record),
					toolName,
					toolCallId,
					input: summarizeToolInput(input),
					status: "running",
				});
				entries.push(entry);
				if (toolCallId) {
					pendingTools.set(toolCallId, entry);
				}
			}
			return;
		}

		case "action_result": {
			// Tool call result. Closes the pending call.
			const actionId = readString(payload, "action_id");
			const result = asRecord(payload.result);
			const innerResult = asRecord(result?.result);
			const output = innerResult?.output;
			let outputText: string | null = null;
			if (typeof output === "string") {
				outputText = output;
			} else if (Array.isArray(output)) {
				outputText = textFromContent(output);
			} else if (output !== null && typeof output === "object") {
				const obj = output as Record<string, unknown>;
				outputText = readString(obj, "text") ?? readString(obj, "output") ?? textFromContent(obj.content);
			}
			if (outputText === null) {
				outputText = readString(innerResult, "text") ?? readString(innerResult, "output");
			}
			const isError = readString(innerResult, "error") !== null;

			if (actionId) {
				const target = pendingTools.get(actionId);
				if (target) {
					target.toolOutput = entryText(outputText)?.text ?? target.toolOutput;
					target.toolOutputTruncated = entryText(outputText)?.truncated ?? target.toolOutputTruncated;
					target.toolStatus = isError ? "failed" : "completed";
					pendingTools.delete(actionId);
					return;
				}
			}
			if (outputText) {
				// Result without a matching intent in the read window.
				entries.push(
					toolEntry({
						id: `${recordId}:result`,
						ts: readTimestamp(record),
						toolName: null,
						toolCallId: actionId,
						input: null,
						status: isError ? "failed" : "completed",
						output: entryText(outputText),
					}),
				);
			}
			return;
		}

		case "compaction": {
			entries.push(
				baseEntry(
					`${recordId}:compact`,
					"notice",
					readTimestamp(record),
					entryText("Vibe compacted the conversation here, so earlier context reached the model as a summary."),
				),
			);
			return;
		}

		default: {
			// Unknown record version or type — report as a warning, don't silently drop.
			const version = readNumber(record, "recovery_journal_record_version");
			warnings.push(
				`Unknown Vibe journal record type "${type}" (version ${version ?? "?"}) at sequence ${seq ?? "?"}`,
			);
			return;
		}
	}
}

/**
 * Parses a legacy messages.jsonl record into transcript entries.
 */
function parseLegacyMessageRecord(
	entries: RuntimeTranscriptEntry[],
	pendingTools: Map<string, RuntimeTranscriptEntry>,
	record: Record<string, unknown>,
	recordIndex: number,
): void {
	const role = readString(record, "role");
	const recordId = readString(record, "id") ?? `vibe-legacy-${recordIndex}`;
	const ts = readTimestamp(record);
	const content = record.content;

	if (role === "user" || role === "assistant") {
		if (typeof content === "string") {
			const text = entryText(content);
			if (text) {
				entries.push(baseEntry(recordId, role, ts, text));
			}
			return;
		}
		if (Array.isArray(content)) {
			for (let i = 0; i < content.length; i += 1) {
				const block = asRecord(content[i]);
				if (!block) {
					continue;
				}
				const blockType = readString(block, "type");
				if (blockType === "text") {
					const text = entryText(readString(block, "text"));
					if (text) {
						entries.push(baseEntry(`${recordId}:t${i}`, role, ts, text));
					}
				} else if (blockType === "thinking" || blockType === "reasoning") {
					const text = entryText(readString(block, "thinking") ?? readString(block, "text"));
					if (text) {
						entries.push(baseEntry(`${recordId}:h${i}`, "thinking", ts, text));
					}
				} else if (blockType === "tool_call" || blockType === "toolCall") {
					const toolCallId = readString(block, "id");
					const toolName = readString(block, "name");
					const entry = toolEntry({
						id: `${recordId}:c${i}`,
						ts,
						toolName,
						toolCallId,
						input: summarizeToolInput(block.arguments ?? block.input),
						status: "running",
					});
					entries.push(entry);
					if (toolCallId) {
						pendingTools.set(toolCallId, entry);
					}
				}
			}
		}
		return;
	}

	if (role === "tool" || role === "toolResult") {
		const toolCallId = readString(record, "toolCallId") ?? readString(record, "tool_call_id");
		const toolName = readString(record, "toolName") ?? readString(record, "name");
		const isError = record.isError === true || readString(record, "error") !== null;
		const output = entryText(
			textFromContent(content) ?? readString(record, "output") ?? readString(record, "content"),
		);

		if (toolCallId) {
			const target = pendingTools.get(toolCallId);
			if (target) {
				target.toolOutput = output?.text ?? target.toolOutput;
				target.toolOutputTruncated = output?.truncated ?? target.toolOutputTruncated;
				target.toolStatus = isError ? "failed" : "completed";
				pendingTools.delete(toolCallId);
				return;
			}
		}
		entries.push(
			toolEntry({
				id: recordId,
				ts,
				toolName,
				toolCallId,
				input: null,
				status: isError ? "failed" : "completed",
				output,
			}),
		);
		return;
	}

	if (role === "system") {
		// System records are typically the rendered prompt — skip.
		return;
	}
}

/**
 * Parses all lines from a JSONL file into transcript entries.
 */
export function parseVibeJsonlLines(
	lines: readonly string[],
	options: { layout: "unified" | "legacy"; droppedRecords?: boolean } = { layout: "unified" },
): VibeTranscriptPage {
	const entries: RuntimeTranscriptEntry[] = [];
	const pendingTools = new Map<string, RuntimeTranscriptEntry>();
	const warnings: string[] = [];
	let recordCount = 0;
	let omittedRecords = 0;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (!line || line.trim().length === 0) {
			continue;
		}
		const record = parseJsonLine(line);
		if (!record) {
			// Partially written final line or malformed JSON.
			omittedRecords += 1;
			warnings.push(`Unparseable Vibe record at line ${i + 1} (possibly a partially written final line)`);
			continue;
		}
		recordCount += 1;

		if (options.layout === "unified") {
			parseUnifiedJournalRecord(entries, pendingTools, record, warnings);
		} else {
			parseLegacyMessageRecord(entries, pendingTools, record, i);
		}
	}

	return {
		entries,
		droppedRecords: options.droppedRecords === true,
		sessionId: null,
		warnings,
		recordCount,
		omittedRecords,
	};
}

/**
 * Reads and parses a resolved Vibe session into transcript entries.
 */
export async function readVibeTranscript(session: VibeResolvedSession): Promise<VibeTranscriptPage> {
	const warnings: string[] = [];
	let omittedRecords = 0;
	const droppedRecords = false;
	const sessionId: string | null = session.sessionId;

	if (session.layout === "legacy") {
		if (!session.messagesFile) {
			return {
				entries: [],
				droppedRecords: false,
				sessionId,
				warnings: ["Legacy session has no messages.jsonl file"],
				recordCount: 0,
				omittedRecords: 0,
			};
		}
		// Read the messages.jsonl file.
		try {
			const content = await readFile(session.messagesFile, "utf8");
			const lines = content.split("\n").filter((l) => l.trim().length > 0);
			const page = parseVibeJsonlLines(lines, { layout: "legacy" });
			return {
				...page,
				sessionId: (session.meta?.session_id as string) ?? sessionId,
				warnings: [...warnings, ...page.warnings],
			};
		} catch (error) {
			return {
				entries: [],
				droppedRecords: false,
				sessionId,
				warnings: [
					`Could not read legacy messages.jsonl: ${error instanceof Error ? error.message : String(error)}`,
				],
				recordCount: 0,
				omittedRecords: 0,
			};
		}
	}

	// Unified layout: read checkpoint + journal segments.
	if (!session.journalFiles || session.journalFiles.length === 0) {
		return {
			entries: [],
			droppedRecords: false,
			sessionId,
			warnings: ["Unified session has no journal files"],
			recordCount: 0,
			omittedRecords: 0,
		};
	}

	const allLines: string[] = [];
	for (const journalFile of session.journalFiles) {
		try {
			const content = await readFile(journalFile, "utf8");
			const lines = content.split("\n").filter((l) => l.trim().length > 0);
			allLines.push(...lines);
		} catch (error) {
			warnings.push(
				`Could not read journal file ${journalFile}: ${error instanceof Error ? error.message : String(error)}`,
			);
			omittedRecords += 1;
		}
	}

	const page = parseVibeJsonlLines(allLines, { layout: "unified", droppedRecords });
	return {
		...page,
		sessionId: (session.unifiedMeta?.session_id as string) ?? sessionId,
		warnings: [...warnings, ...page.warnings],
		recordCount: page.recordCount,
		omittedRecords: page.omittedRecords + omittedRecords,
	};
}
