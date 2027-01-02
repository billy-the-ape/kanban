// AUTOREV-05: Markdown review body renderer.
//
// Preserves Markdown rather than flattening it into prose. Adds collapsible
// **Changed files inspected** and **Related files inspected** sections.
// Each entry links to the file at the exact reviewed head and retains the
// reviewer's note as Markdown. CI run ID, conclusion, and URL are contextual
// metadata only; never present them as reviewer-executed verification.
import type { AutoReviewVerdict } from "./verdict-schema";

/** Context for rendering the review body. */
export interface ReviewRenderContext {
	/** Exact head SHA under review (for file links). */
	headSha: string;
	/** Repository in "owner/repo" format. */
	repository: string;
	/** PR number. */
	prNumber: number;
	/** Stable publication marker (Kanban-generated, included in body). */
	publicationMarker: string;
	/** Candidate digest (hash of the validated verdict). */
	candidateDigest: string;
	/** Sanitized CI context (optional, contextual only). */
	ciSummary?: string;
}

/** Build a GitHub file link at the exact reviewed head SHA. */
function fileLinkAtHead(repository: string, headSha: string, filename: string): string {
	// GitHub blob URL at a specific commit SHA
	return `https://github.com/${repository}/blob/${headSha}/${filename}`;
}

/** Escape a filename for use in a Markdown link. */
function escapeMarkdownLinkText(text: string): string {
	return text.replace(/\[|\]|\(|\)/g, (ch) => `\\${ch}`);
}

/**
 * Render a collapsible section for inspected files.
 * Uses GitHub's <details>/<summary> HTML for collapsibility.
 */
function renderCollapsibleSection(
	title: string,
	entries: Array<{ filename: string; note: string | null }>,
	context: ReviewRenderContext,
): string {
	if (entries.length === 0) {
		return "";
	}
	let html = `<details>\n<summary><strong>${title}</strong> (${entries.length})</summary>\n\n`;
	for (const entry of entries) {
		const link = fileLinkAtHead(context.repository, context.headSha, entry.filename);
		const name = escapeMarkdownLinkText(entry.filename);
		html += `- [${name}](${link})`;
		if (entry.note !== null && entry.note.trim() !== "") {
			html += ` — ${entry.note}`;
		}
		html += "\n";
	}
	html += "\n</details>\n";
	return html;
}

/**
 * Render the full review body from a validated verdict.
 * Preserves the reviewer's Markdown body and appends collapsible sections
 * for changed-file and related-file inspections.
 */
export function renderReviewBody(verdict: AutoReviewVerdict, context: ReviewRenderContext): string {
	let body = verdict.body;

	// Append a publication marker footer so remote read-back can reconcile
	// by marker + expected actor/head/state.
	body += `\n\n---\n`;
	body += `*Published by Kanban auto-review · marker: \`${context.publicationMarker}\` · candidate: \`${context.candidateDigest}\`*\n`;

	// CI context (if provided) — clearly labeled as contextual, not reviewer verification
	if (context.ciSummary && context.ciSummary.trim() !== "") {
		body += `\n\n> **CI context** (not reviewer-executed verification): ${context.ciSummary}\n`;
	}

	// Collapsible changed-files inspected section
	const changedSection = renderCollapsibleSection("Changed files inspected", verdict.changedFilesInspected, context);
	if (changedSection) {
		body += `\n${changedSection}`;
	}

	// Collapsible related-files inspected section
	const relatedSection = renderCollapsibleSection("Related files inspected", verdict.relatedFilesInspected, context);
	if (relatedSection) {
		body += `\n${relatedSection}`;
	}

	return body;
}

/**
 * Generate a stable unique publication marker.
 * Kanban-generated and included in the review body for read-back reconciliation.
 */
export function generatePublicationMarker(input: {
	canonicalPrKey: string;
	headSha: string;
	fingerprint: string;
}): string {
	// Use a hash of the stable run fingerprint + head SHA for uniqueness
	// while keeping the marker short and readable.
	const material = `${input.canonicalPrKey}|${input.headSha}|${input.fingerprint}`;
	// Simple non-crypto hash for a readable marker (not a security token)
	let hash = 0;
	for (let i = 0; i < material.length; i++) {
		hash = (hash << 5) - hash + material.charCodeAt(i);
		hash |= 0;
	}
	return `kanban-autorev-${Math.abs(hash).toString(36)}`;
}

/**
 * Compute a candidate digest (SHA-256 of the verdict JSON).
 * Used for journal and read-back reconciliation.
 */
export function computeCandidateDigest(verdict: AutoReviewVerdict): string {
	const material = JSON.stringify(verdict);
	// Simple hash for digest (not cryptographic, just for identity)
	let hash = 0;
	for (let i = 0; i < material.length; i++) {
		hash = (hash << 5) - hash + material.charCodeAt(i);
		hash |= 0;
	}
	return Math.abs(hash).toString(36);
}
