import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readTailLines } from "../../../src/transcript/tail-reader";

/**
 * AA-ACTIVITY: the tail reader is the only thing standing between a browser
 * request and a Pi session file that grows for hours. What has to stay true is
 * that the window is *whole*: every line once, in order, and never a fragment
 * stitched from two read passes. A duplicated record is not cosmetic here -
 * entry ids come from the records, so duplicates reach the cursor paging and the
 * panel renders the same row twice.
 */

const CHUNK_BYTES = 256 * 1024;

let tempDir: string | null = null;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "kanban-tail-reader-"));
});

afterEach(async () => {
	if (tempDir) {
		await rm(tempDir, { recursive: true, force: true });
		tempDir = null;
	}
});

async function sessionFile(name: string, lines: string[]): Promise<string> {
	const path = join(tempDir ?? "", name);
	await writeFile(path, `${lines.join("\n")}\n`, "utf8");
	return path;
}

function linesOf(count: number, prefix: string, padTo?: number): string[] {
	return Array.from({ length: count }, (_, index) => {
		const line = `${prefix}-${index}`;
		return padTo ? line.padEnd(padTo, "x") : line;
	});
}

function requireTempDir(): string {
	if (!tempDir) {
		throw new Error("temp directory was removed");
	}
	return tempDir;
}

describe("readTailLines", () => {
	it("returns a small file whole in one pass", async () => {
		const lines = linesOf(400, "small");
		const path = await sessionFile("small.jsonl", lines);

		const result = await readTailLines({ path, maxBytes: 6 * 1024 * 1024, maxLines: 4_000 });

		expect(result.lines).toEqual(lines);
		expect(result.droppedPrefix).toBe(false);
		expect(result.droppedLines).toBe(false);
	});

	it("returns every line exactly once when the tail spans two read passes", async () => {
		// Just over one chunk: the second pass has fewer file bytes left than the
		// chunk size, so a size not clamped to the remaining bytes re-reads bytes
		// the first pass already covered and duplicates the overlap.
		const lines = linesOf(3_000, "two-pass", 100);
		const path = await sessionFile("two-pass.jsonl", lines);
		expect(Buffer.byteLength(`${lines.join("\n")}\n`)).toBeGreaterThan(CHUNK_BYTES);
		expect(Buffer.byteLength(`${lines.join("\n")}\n`)).toBeLessThan(CHUNK_BYTES * 2);

		const result = await readTailLines({ path, maxBytes: 6 * 1024 * 1024, maxLines: 4_000 });

		expect(result.lines).toEqual(lines);
		expect(new Set(result.lines).size).toBe(result.lines.length);
		expect(result.droppedPrefix).toBe(false);
		expect(result.droppedLines).toBe(false);
	});

	it("returns every line exactly once over three read passes with multi-byte text", async () => {
		const lines = linesOf(5_000, "three-pass-émoji-😀", 120);
		const path = await sessionFile("three-pass.jsonl", lines);
		expect(Buffer.byteLength(`${lines.join("\n")}\n`)).toBeGreaterThan(CHUNK_BYTES * 2);

		const result = await readTailLines({ path, maxBytes: 6 * 1024 * 1024, maxLines: 6_000 });

		expect(result.lines).toEqual(lines);
		expect(new Set(result.lines).size).toBe(result.lines.length);
		expect(result.droppedPrefix).toBe(false);
	});

	it("keeps whole lines only and says older records were skipped", async () => {
		const lines = linesOf(9_000, "big", 100);
		const path = await sessionFile("big.jsonl", lines);
		// A window smaller than the file, deliberately ending mid-line.
		const maxBytes = CHUNK_BYTES + 44 * 1024;

		const result = await readTailLines({ path, maxBytes, maxLines: 4_000 });

		expect(result.droppedPrefix).toBe(true);
		expect(result.bytesRead).toBe(maxBytes);
		// The fragment at the front of the window is dropped, so what is returned
		// is a contiguous run of real records, each appearing once.
		expect(result.lines.length).toBeGreaterThan(0);
		expect(new Set(result.lines).size).toBe(result.lines.length);
		for (const line of result.lines) {
			expect(line.startsWith("big-")).toBe(true);
		}
		expect(lines.indexOf(result.lines[0] ?? "")).toBeGreaterThan(0);
	});

	it("reports dropped lines when the window held more records than asked for", async () => {
		const lines = linesOf(5_000, "many", 100);
		const path = await sessionFile("many.jsonl", lines);

		const result = await readTailLines({ path, maxBytes: CHUNK_BYTES * 8, maxLines: 20 });

		expect(result.droppedLines).toBe(true);
		expect(result.lines).toEqual(lines.slice(-20));
	});

	it("reads a file that grows between reads without repeating a line", async () => {
		const directory = requireTempDir();
		const path = join(directory, "append.jsonl");
		const first = linesOf(2_600, "append", 100);
		await writeFile(path, `${first.join("\n")}\n`, "utf8");

		const before = await readTailLines({ path, maxBytes: 6 * 1024 * 1024, maxLines: 4_000 });
		await writeFile(path, `${[...first, "append-last"].join("\n")}\n`, "utf8");
		const after = await readTailLines({ path, maxBytes: 6 * 1024 * 1024, maxLines: 4_000 });

		expect(after.lines.at(-1)).toBe("append-last");
		expect(new Set(after.lines).size).toBe(after.lines.length);
		expect(after.lines.length).toBe(before.lines.length + 1);
	});

	it("treats a missing file as no history rather than an error", async () => {
		const result = await readTailLines({
			path: join(requireTempDir(), "absent.jsonl"),
			maxBytes: 1024,
			maxLines: 10,
		});

		expect(result).toEqual({ lines: [], droppedPrefix: false, droppedLines: false, bytesRead: 0 });
	});
});
