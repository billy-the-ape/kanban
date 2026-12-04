import { open, stat } from "node:fs/promises";

/**
 * AA-ACTIVITY: bounded tail reader for append-only session histories.
 *
 * A transcript read must never size itself to the file: an agent that has been
 * running for hours writes a JSONL log of tens of megabytes, and the browser is
 * asking for the last page. Reading backwards in fixed chunks keeps one request
 * cheap, and the two `dropped*` flags tell the caller that older records exist
 * without it having to read them, which is exactly what "Load older" and the
 * terminal fallback need.
 */

/** Read window growth per step. Small so a typical tail stays a single read. */
const CHUNK_BYTES = 256 * 1024;

export interface TailLines {
	/** File lines in ascending order, without their newline. Never empty-safe: may be []. */
	lines: string[];
	/** True when bytes before the read window existed, so older records were skipped. */
	droppedPrefix: boolean;
	/** True when the read window held more lines than `maxLines`. */
	droppedLines: boolean;
	/** Bytes actually read, for diagnostics. */
	bytesRead: number;
}

export interface ReadTailLinesInput {
	path: string;
	maxBytes: number;
	maxLines: number;
}

function splitCompleteLines(text: string, droppedPrefix: boolean): string[] {
	const lines = text.split("\n");
	// A window that starts mid-file almost always starts mid-line: that fragment
	// is not a whole record and would parse as garbage, so it is dropped rather
	// than fed to the parser.
	if (droppedPrefix && lines.length > 0) {
		lines.shift();
	}
	// A trailing empty element is the file's final newline, not an empty record.
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

/**
 * Reads at most `maxBytes` bytes and at most `maxLines` lines from the end of a
 * file. A missing or unreadable file yields an empty window with nothing
 * dropped, which callers report as "no history" rather than an error.
 */
export async function readTailLines(input: ReadTailLinesInput): Promise<TailLines> {
	const maxBytes = Math.max(1, Math.min(input.maxBytes, CHUNK_BYTES * 64));
	const maxLines = Math.max(1, input.maxLines);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		const info = await stat(input.path);
		if (!info.isFile() || info.size === 0) {
			return { lines: [], droppedPrefix: false, droppedLines: false, bytesRead: 0 };
		}
		handle = await open(input.path, "r");
		let bytesRead = 0;
		let newlines = 0;
		const chunks: Buffer[] = [];
		let reachedStart = false;
		while (bytesRead < maxBytes) {
			// Clamped by the bytes of the file that are not covered yet: without that
			// third term the final pass clamps its offset to 0 and re-reads bytes the
			// previous pass already stored, so the joined text repeats every record in
			// the overlap and glues two partial lines together at the join point.
			// Duplicated records mean duplicated entry ids downstream.
			const size = Math.min(CHUNK_BYTES, maxBytes - bytesRead, info.size - bytesRead);
			if (size <= 0) {
				reachedStart = true;
				break;
			}
			const offset = info.size - bytesRead - size;
			const buffer = Buffer.alloc(size);
			const { bytesRead: read } = await handle.read(buffer, 0, size, offset);
			// Buffers are joined before decoding so a chunk boundary in the middle
			// of a multi-byte character cannot corrupt the text.
			chunks.unshift(buffer.subarray(0, read));
			newlines += countBufferNewlines(buffer.subarray(0, read));
			bytesRead += read;
			if (offset === 0 || read === 0) {
				reachedStart = true;
				break;
			}
			// One line more than needed is enough to know lines were dropped.
			if (newlines > maxLines) {
				break;
			}
		}
		const droppedPrefix = !reachedStart;
		const all = splitCompleteLines(Buffer.concat(chunks).toString("utf8"), droppedPrefix);
		const droppedLines = all.length > maxLines;
		const lines = droppedLines ? all.slice(all.length - maxLines) : all;
		return { lines, droppedPrefix, droppedLines, bytesRead };
	} catch {
		return { lines: [], droppedPrefix: false, droppedLines: false, bytesRead: 0 };
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

function countBufferNewlines(buffer: Buffer): number {
	let count = 0;
	for (let i = 0; i < buffer.length; i += 1) {
		if (buffer[i] === 0x0a) {
			count += 1;
		}
	}
	return count;
}
