// ER-08: how a project declares the routes its changed files belong to.
//
// A preview follow target is only ever a *validated same-preview relative
// route*: the project declares small mappings in
// `<repoRoot>/.cline/kanban/preview-routes.json`, and the follow resolver maps
// the turn's bounded changed-path list through them. Every rule here is a
// refusal or a reported issue, never a guess:
//
// - the file is ordinary project content, parsed with hard bounds (entry
//   count, string lengths) and schema-checked field by field;
// - a route must be root-relative on the preview origin (no scheme, no `//`,
//   no backslash, no `..`, no control characters) — the same shape a Playwright
//   `goto` interaction is held to;
// - a match pattern is a repository-relative path prefix; a path matches when
//   it equals the pattern or starts with `pattern + "/"`, so `web-ui/src`
//   never silently matches `web-ui/src-other`;
// - a changed file that matches several entries pointing at *different*
//   targets is ambiguous: the resolver reports it instead of picking one.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const PREVIEW_ROUTE_MAPPINGS_FILENAME = "preview-routes.json";
export const PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION = 1;
/** Hard bounds: a mapping file is small, human-written project content. */
export const PREVIEW_ROUTE_MAPPINGS_MAX_ENTRIES = 32;
export const PREVIEW_ROUTE_MAPPINGS_MAX_PATTERNS_PER_ENTRY = 16;
export const PREVIEW_ROUTE_MAPPINGS_MAX_PATTERN_CHARS = 300;
export const PREVIEW_ROUTE_MAPPINGS_MAX_ROUTE_CHARS = 500;
export const PREVIEW_ROUTE_MAPPINGS_MAX_COMPONENT_CHARS = 100;
export const PREVIEW_ROUTE_MAPPINGS_MAX_ID_CHARS = 64;

/** One declared mapping: path-prefix patterns → one preview route (+ optional component anchor). */
export interface PreviewRouteMappingEntry {
	/** Stable id an agent hint may also name (e.g. `kanban-board`). */
	id: string;
	/** Repository-relative path prefixes this entry covers. */
	match: string[];
	/** Same-preview root-relative route, optionally with a query (e.g. `/demo-project?task=demo4`). */
	route: string;
	/** Optional stable component anchor for in-place focus (opt-in app anchors). */
	component: string | null;
}

export interface PreviewRouteMappings {
	schemaVersion: number;
	routes: PreviewRouteMappingEntry[];
}

/** A validation problem in the stored file. `field` is empty for file-level problems. */
export interface PreviewRouteMappingsIssue {
	field: string;
	message: string;
}

export interface PreviewRouteMappingsRead {
	/** The declared mappings when the file parsed faithfully; empty when it did not. */
	mappings: PreviewRouteMappings | null;
	/** Problems worth reporting. An absent file is an ordinary state, not an issue. */
	issues: PreviewRouteMappingsIssue[];
	/** False when no mapping file exists for this repo root (absence, proven by ENOENT). */
	present: boolean;
}

const MAPPING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

// Checked by code point, not by a regex, so no control character ever appears
// in this module's source either (same convention as preview-check-policy).
function hasControlCharacters(value: string): boolean {
	return Array.from(value).some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code <= 0x1f || code === 0x7f;
	});
}

/**
 * The route rule shared with a Playwright `goto` interaction: root-relative on
 * the preview origin, no scheme, no `//`, no backslash, no `..` segments, no
 * control characters. A follow target is only ever navigated through this
 * shape, so the shape is validated here at declaration time and again at
 * resolution time.
 */
export function validatePreviewFollowRoute(route: string): string | null {
	if (route.length === 0) {
		return "the route must not be empty.";
	}
	if (route.length > PREVIEW_ROUTE_MAPPINGS_MAX_ROUTE_CHARS) {
		return `the route exceeds the ${String(PREVIEW_ROUTE_MAPPINGS_MAX_ROUTE_CHARS)}-character bound.`;
	}
	if (hasControlCharacters(route)) {
		return "the route contains control characters.";
	}
	if (!route.startsWith("/") || route.startsWith("//") || route.includes("\\")) {
		return "the route must be root-relative on the preview origin (no scheme, no //, no backslash).";
	}
	if (route.split("/").includes("..")) {
		return "the route must not contain .. segments.";
	}
	if (/:\/\//.test(route)) {
		return "the route must not contain a URL scheme.";
	}
	return null;
}

function validateMatchPattern(pattern: unknown): string | null {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return "every match pattern must be a non-empty string.";
	}
	if (pattern.length > PREVIEW_ROUTE_MAPPINGS_MAX_PATTERN_CHARS) {
		return `a match pattern exceeds the ${String(PREVIEW_ROUTE_MAPPINGS_MAX_PATTERN_CHARS)}-character bound.`;
	}
	if (hasControlCharacters(pattern)) {
		return "a match pattern contains control characters.";
	}
	if (pattern.includes("\\")) {
		return "a match pattern must use forward slashes.";
	}
	if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) {
		return "a match pattern must be repository-relative (no leading slash, no drive).";
	}
	const segments = pattern.split("/");
	if (segments.includes("..") || segments.includes(".") || segments[segments.length - 1] === "") {
		return "a match pattern must not contain . or .. segments or a trailing slash.";
	}
	return null;
}

function validateComponent(component: unknown): string | null {
	if (component === null || component === undefined) {
		return null;
	}
	if (typeof component !== "string") {
		return "a component anchor must be a string or null.";
	}
	if (component.length === 0) {
		return "a component anchor must not be empty (use null for none).";
	}
	if (component.length > PREVIEW_ROUTE_MAPPINGS_MAX_COMPONENT_CHARS) {
		return `a component anchor exceeds the ${String(PREVIEW_ROUTE_MAPPINGS_MAX_COMPONENT_CHARS)}-character bound.`;
	}
	if (hasControlCharacters(component)) {
		return "a component anchor contains control characters.";
	}
	return null;
}

/**
 * Validates one parsed mapping object. Returns the normalized entry or the
 * first problem, field-qualified so the pane can name it.
 */
export function validatePreviewRouteMappingEntry(raw: unknown):
	| {
			entry: PreviewRouteMappingEntry;
	  }
	| {
			issue: PreviewRouteMappingsIssue;
	  } {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { issue: { field: "routes", message: "every mapping entry must be an object." } };
	}
	const record = raw as Record<string, unknown>;
	const id = record.id;
	if (typeof id !== "string" || !MAPPING_ID_PATTERN.test(id)) {
		return {
			issue: {
				field: "id",
				message: `an entry id must match ${MAPPING_ID_PATTERN.source}.`,
			},
		};
	}
	const match = record.match;
	if (!Array.isArray(match) || match.length === 0) {
		return { issue: { field: `${id}.match`, message: "an entry needs at least one match pattern." } };
	}
	if (match.length > PREVIEW_ROUTE_MAPPINGS_MAX_PATTERNS_PER_ENTRY) {
		return {
			issue: {
				field: `${id}.match`,
				message: `an entry carries at most ${String(PREVIEW_ROUTE_MAPPINGS_MAX_PATTERNS_PER_ENTRY)} match patterns.`,
			},
		};
	}
	const patterns: string[] = [];
	for (const [index, pattern] of match.entries()) {
		const issue = validateMatchPattern(pattern);
		if (issue !== null) {
			return { issue: { field: `${id}.match[${String(index)}]`, message: issue } };
		}
		patterns.push((pattern as string).replace(/\/+$/u, ""));
	}
	const route = record.route;
	if (typeof route !== "string") {
		return { issue: { field: `${id}.route`, message: "an entry needs a root-relative route string." } };
	}
	const routeIssue = validatePreviewFollowRoute(route);
	if (routeIssue !== null) {
		return { issue: { field: `${id}.route`, message: routeIssue } };
	}
	const componentIssue = validateComponent(record.component);
	if (componentIssue !== null) {
		return { issue: { field: `${id}.component`, message: componentIssue } };
	}
	return {
		entry: {
			id,
			match: patterns,
			route,
			component: typeof record.component === "string" ? record.component : null,
		},
	};
}

/** Validates a whole parsed file. Every problem is reported at once. */
export function validatePreviewRouteMappings(raw: unknown): {
	mappings: PreviewRouteMappings;
	issues: PreviewRouteMappingsIssue[];
} {
	const issues: PreviewRouteMappingsIssue[] = [];
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			mappings: { schemaVersion: PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION, routes: [] },
			issues: [{ field: "", message: "the file must contain a JSON object." }],
		};
	}
	const record = raw as Record<string, unknown>;
	const schemaVersion = record.schemaVersion;
	if (schemaVersion !== PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION) {
		issues.push({
			field: "schemaVersion",
			message: `unsupported schemaVersion (expected ${String(PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION)}).`,
		});
	}
	const routes = record.routes;
	if (!Array.isArray(routes)) {
		issues.push({ field: "routes", message: "routes must be an array." });
		return { mappings: { schemaVersion: PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION, routes: [] }, issues };
	}
	if (routes.length > PREVIEW_ROUTE_MAPPINGS_MAX_ENTRIES) {
		issues.push({
			field: "routes",
			message: `at most ${String(PREVIEW_ROUTE_MAPPINGS_MAX_ENTRIES)} mapping entries may be declared.`,
		});
	}
	const entries: PreviewRouteMappingEntry[] = [];
	const seenIds = new Set<string>();
	for (const [index, rawEntry] of routes.slice(0, PREVIEW_ROUTE_MAPPINGS_MAX_ENTRIES).entries()) {
		const result = validatePreviewRouteMappingEntry(rawEntry);
		if ("issue" in result) {
			issues.push({ field: `routes[${String(index)}].${result.issue.field}`, message: result.issue.message });
			continue;
		}
		if (seenIds.has(result.entry.id)) {
			issues.push({ field: `routes[${String(index)}].id`, message: `duplicate mapping id "${result.entry.id}".` });
			continue;
		}
		seenIds.add(result.entry.id);
		entries.push(result.entry);
	}
	return { mappings: { schemaVersion: PREVIEW_ROUTE_MAPPINGS_SCHEMA_VERSION, routes: entries }, issues };
}

/**
 * Reads and validates the project's mapping file. A missing file is an ordinary
 * absence (`present: false`, no issues): most projects declare no mappings and
 * Follow simply reports that none apply. Anything else that cannot be read or
 * parsed is reported, never guessed.
 */
export async function readPreviewRouteMappings(repoRoot: string): Promise<PreviewRouteMappingsRead> {
	const path = join(repoRoot, ".cline", "kanban", PREVIEW_ROUTE_MAPPINGS_FILENAME);
	let rawText: string;
	try {
		rawText = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { mappings: null, issues: [], present: false };
		}
		return {
			mappings: null,
			issues: [{ field: "", message: `the mapping file could not be read (${String(code ?? "unknown error")}).` }],
			present: true,
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return { mappings: null, issues: [{ field: "", message: "the mapping file is not valid JSON." }], present: true };
	}
	const { mappings, issues } = validatePreviewRouteMappings(parsed);
	return { mappings: issues.length > 0 ? null : mappings, issues, present: true };
}

/**
 * True when `pattern` covers `path`: an exact file match or a directory-prefix
 * match at a segment boundary, so `web-ui/src` never matches `web-ui/src-other`.
 */
export function previewMatchPatternCovers(pattern: string, path: string): boolean {
	return path === pattern || path.startsWith(`${pattern}/`);
}

export interface PreviewRouteTargetResolution {
	/** The single mapped target, or null when nothing mapped or the mapping was ambiguous. */
	target: { route: string; component: string | null; mappingIds: string[] } | null;
	/** The distinct routes the changed files mapped to (for the ambiguity report). */
	candidates: Array<{ route: string; component: string | null; mappingIds: string[] }>;
}

/**
 * Maps a bounded changed-path list through the declared entries. A deterministic
 * result only when every matched entry points at the same target: shared
 * components and ambiguous files yield `null` with the candidate list reported,
 * and backend-only changes (nothing matched) yield `null` silently.
 */
export function resolvePreviewRouteTargets(
	mappings: PreviewRouteMappings,
	changedPaths: readonly string[],
): PreviewRouteTargetResolution {
	const byTarget = new Map<string, { route: string; component: string | null; mappingIds: string[] }>();
	for (const path of changedPaths) {
		for (const entry of mappings.routes) {
			if (!entry.match.some((pattern) => previewMatchPatternCovers(pattern, path))) {
				continue;
			}
			const key = `${entry.route}\u0000${entry.component ?? ""}`;
			const existing = byTarget.get(key);
			if (existing) {
				if (!existing.mappingIds.includes(entry.id)) {
					existing.mappingIds.push(entry.id);
				}
			} else {
				byTarget.set(key, { route: entry.route, component: entry.component, mappingIds: [entry.id] });
			}
		}
	}
	const candidates = [...byTarget.values()].sort((left, right) => left.route.localeCompare(right.route));
	if (candidates.length !== 1) {
		return { target: null, candidates };
	}
	return { target: candidates[0] ?? null, candidates };
}

/**
 * Validates an agent-declared follow hint against the declared mappings: the
 * hint may name a mapping route or a mapping id, and it must resolve to exactly
 * one entry. An unmapped or ambiguous hint is a refusal at request time.
 */
export function findPreviewMappingForHint(
	mappings: PreviewRouteMappings,
	hint: { route: string; component?: string | undefined },
): PreviewRouteMappingEntry | null {
	const matches = mappings.routes.filter((entry) => entry.route === hint.route || entry.id === hint.route);
	if (matches.length !== 1) {
		return null;
	}
	return matches[0] ?? null;
}
