// COMMENT-0: publication attribution for implementation-agent PR writes.
//
// Pure detection + identity extraction over implementation task tool calls.
// Only recognized write operations are considered, and identities come
// exclusively from attributable API responses or returned comment/review
// URLs — never from command text, quoted reply bodies, read-only output, or
// arbitrary URLs in a mixed tool result. The result is publication
// attribution metadata (which exact identities the implementation session
// published), not a ledger of feedback fixes, decisions, or repair outcomes.
//
// Known limitation (documented, not hidden): arbitrary opaque scripts or
// deliberately suppressed output cannot be exhaustively attributed while
// preserving unrestricted terminal access. Those cases surface as an
// explicit capture uncertainty instead of silently registering (or missing)
// identities.
import { createHash } from "node:crypto";
import { tokenizeCommandFragment } from "../core/pull-request-providers/creation-command-gate";

export type PrPublishedIdentityKind = "conversation" | "inline" | "review";

/** One implementation-published GitHub feedback item (kind + database id). */
export interface PrPublishedIdentity {
	kind: PrPublishedIdentityKind;
	id: number;
}

/** Namespaced identity string matching the feedback event provider ids. */
export function prPublishedIdentityKey(identity: PrPublishedIdentity): string {
	return `${identity.kind}-${identity.id}`;
}

/** A github.com PR selection target (matches RuntimeTaskPullRequest fields). */
export interface PrPublicationTarget {
	host: string;
	/** "owner/repo". */
	repository: string;
	number: number;
}

/** A recognized PR-feedback write operation in one command fragment. */
export interface PrPublicationOperation {
	/** Minimal label for attribution: "gh pr comment" | "gh api" | "gh api graphql" | "gh pr review". */
	operation: string;
	/**
	 * The feedback kind the write produces, or null for a write-looking
	 * `gh api` call whose endpoint cannot be attributed to a comment,
	 * review, or inline reply: it is a recognized publication whose output
	 * can never yield identities (always an uncertain capture).
	 */
	kind: PrPublishedIdentityKind | null;
	explicitRepository: string | null;
	explicitNumber: number | null;
	/** The command fragment that produced this operation (ties output to the write). */
	fragment: string;
	/**
	 * True when a `gh api` REST write explicitly filters its output to the
	 * created item's database id (`--jq '.id'` / `-q '.id'`), so the result
	 * lines are bare positive integers attributable to this write.
	 */
	bareIdOutput: boolean;
}

/** A detected write, including edits that never surface as publications. */
type RawPublicationOperation = PrPublicationOperation & { edit: boolean };

interface PublicationEvidence {
	bodyDigest: string;
	replyToId: number | null;
}

export type PrPublicationStatus = "none" | "pending" | "published" | "failed" | "uncertain";

export interface PrPublicationObservation {
	evidence?: PublicationEvidence;
	/**
	 * none: no recognized write operation; pending: recognized write before
	 * execution (started phase, output not yet available); published:
	 * identities captured; failed: the write clearly failed (nothing
	 * published); uncertain: a write happened (or may have) and the exact
	 * identity cannot be established from the available evidence.
	 */
	status: PrPublicationStatus;
	/** The linked PR this operation resolved to, when determinable. */
	target: PrPublicationTarget | null;
	/**
	 * True when every operation carried an explicit selector (repository
	 * and/or PR number, including the endpoint of a `gh api` write) that
	 * matches no linked PR: the write demonstrably targets another PR, so
	 * this task's automation is unaffected. An ambiguous selector
	 * (unparseable or matching nothing without being explicit) leaves
	 * `target` null WITHOUT this flag: every linked PR must be treated as
	 * an uncertain capture.
	 */
	explicitUnlinked: boolean;
	operation: string | null;
	kind: PrPublishedIdentityKind | null;
	identities: PrPublishedIdentity[];
	/** Human-readable uncertainty reason (visible in the panel). */
	reason: string | null;
}

const GH_API_WRITE_METHODS = new Set(["POST", "PUT", "PATCH"]);
/** Flags whose next token is a value (skipped when scanning for positionals). */
const GH_VALUE_FLAGS = new Set([
	"-b",
	"--body",
	"--body-file",
	"-F",
	"-R",
	"--repo",
	"-l",
	"--label",
	"--reviewer",
	"--milestone",
	"--project",
]);
/** `gh api` flags whose next token is a value. */
/** gh substitutes these endpoint segments from the current repository. */
const GH_REPO_PLACEHOLDERS = new Set(["{owner}", "{repo}", ":owner", ":repo"]);

/**
 * Whether `gh pr review` arguments publish a review that can carry feedback:
 * a comment or request-changes review (both require a body), or an approval
 * with a body. A bare approval publishes no feedback text.
 */
function isPublishingReview(args: string[]): boolean {
	const has = (...flags: string[]): boolean =>
		args.some(
			(arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)),
		);
	if (has("--comment", "-c", "--request-changes", "-r")) {
		return true;
	}
	return has("--approve", "-a") && has("--body", "-b", "--body-file", "-F");
}

const GH_API_VALUE_FLAGS = new Set([
	"-f",
	"-F",
	"-H",
	"--field",
	"--raw-field",
	"--header",
	"--input",
	"--jq",
	"-q",
	"--hostname",
	"-t",
	"--template",
	"--cache",
	"--method",
	"-X",
	"-p",
	"--preview",
]);
/** `gh api` payload flags: their presence implies a POST when no method is given. */
const GH_API_PAYLOAD_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
/** Shells whose `-c '<script>'` argument is scanned for wrapped `gh` writes. */
const SHELL_COMMANDS = new Set(["bash", "sh", "zsh", "dash"]);

/**
 * Strips one pair of matching surrounding quotes from an attached
 * `--flag='value'` token (the tokenizer does not strip quotes inside
 * attached values), so `--jq='.id'` compares equal to `-q .id`.
 */
function stripMatchingQuotes(value: string | null): string | null {
	if (value === null) {
		return null;
	}
	if (value.length >= 2) {
		const first = value[0];
		const last = value[value.length - 1];
		if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
			return value.slice(1, -1);
		}
	}
	return value;
}
const MAX_SHELL_WRAP_DEPTH = 3;
/**
 * GraphQL mutations that create PR feedback items — the only `gh api graphql`
 * calls that can produce a new eligible feedback event.
 */
const GRAPHQL_FEEDBACK_MUTATION_PATTERN =
	/\b(?:addComment|addPullRequestReview\w*|addCommentsToDraftReview|submitPullRequestReview)\s*[({]/;

function isDigits(value: string): boolean {
	return value.length > 0 && /^\d+$/.test(value);
}

/**
 * Scans one fragment for a `-R/--repo <owner/repo>` (or `-R=...`/`--repo=...`)
 * or a positional PR number. A bare digits token is a PR number only when it
 * directly follows the action (before any flag) or is the sole positional
 * after value flags; anything else (a stray number inside a body, one of
 * several positionals) is ignored rather than mistaken for a selection.
 */
function readPrSelection(tokens: string[], from: number): { repository: string | null; number: number | null } {
	let repository: string | null = null;
	let number: number | null = null;
	const positionals: string[] = [];
	for (let i = from; i < tokens.length; i += 1) {
		const token = tokens[i] ?? "";
		if (token === "-R" || token === "--repo") {
			repository = tokens[i + 1] ?? repository;
			i += 1;
			continue;
		}
		if (token.startsWith("--repo=") || token.startsWith("-R=")) {
			repository = token.slice(token.indexOf("=") + 1);
			continue;
		}
		if (GH_VALUE_FLAGS.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-")) {
			continue;
		}
		positionals.push(token);
	}
	const firstToken = tokens[from] ?? "";
	if (isDigits(firstToken)) {
		number = Number.parseInt(firstToken, 10);
	} else if (positionals.length === 1) {
		const sole = positionals[0] ?? "";
		if (isDigits(sole)) {
			number = Number.parseInt(sole, 10);
		}
	}
	return { repository, number };
}

/**
 * The feedback kind a `gh api` write endpoint produces, and whether the
 * endpoint EDITS existing feedback instead of creating new items:
 *   repos/O/R/issues/N/comments[?/C]       conversation comment create
 *   repos/O/R/pulls/N/comments[?/C]        inline (review) comment create
 *   repos/O/R/pulls/N/reviews              review submission (may carry inlines)
 *   repos/O/R/issues/comments/C            edit an existing issue comment
 *   repos/O/R/pulls/comments/C             edit an existing review comment
 *   repos/O/R/pulls/N/reviews/R            edit an existing review
 * Edits are recognized so they can be deliberately excluded: the endpoint
 * names an item that already exists, so the write publishes no new feedback
 * identity and must not open a new-publication capture (and the edited
 * item's id must never be claimed as implementation-published just because
 * it appears in the endpoint). `gh api` accepts a leading slash, so
 * normalize before matching.
 */
function parseApiWriteEndpoint(endpoint: string): { kind: PrPublishedIdentityKind; edit: boolean } | null {
	const normalized = endpoint.replace(/^\/+/, "");
	// In-thread replies use `.../comments/<id>/replies` (still inline kind).
	const match = /^repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/(\d+)\/comments(?:\/\d+(?:\/replies)?)?$/.exec(normalized);
	if (match) {
		return { kind: match[3] === "issues" ? "conversation" : "inline", edit: false };
	}
	const editComment = /^repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/comments\/\d+$/.exec(normalized);
	if (editComment) {
		return { kind: editComment[3] === "issues" ? "conversation" : "inline", edit: true };
	}
	const reviews = /^repos\/([^/]+)\/([^/]+)\/(pulls)\/(\d+)\/(reviews)$/.exec(normalized);
	if (reviews) {
		return { kind: "review", edit: false };
	}
	const editReview = /^repos\/([^/]+)\/([^/]+)\/(pulls)\/(\d+)\/(reviews)\/\d+$/.exec(normalized);
	if (editReview) {
		return { kind: "review", edit: true };
	}
	return null;
}

/**
 * Detects recognized PR-feedback write operations in raw command strings.
 * Pure string scan (cheap enough to run for every tool call); returns
 * operations in first-appearance order, deduplicated by shape. `--web`
 * variants open a browser instead of an API write and are not publications.
 * Edits of existing feedback are detected internally (they create no new
 * identity) but never appear in the returned publications.
 */
export function detectPublicationOperations(commands: string[]): PrPublicationOperation[] {
	return detectPublicationOperationsInternal(commands)
		.filter((operation) => !operation.edit)
		.map((operation) => ({
			operation: operation.operation,
			kind: operation.kind,
			explicitRepository: operation.explicitRepository,
			explicitNumber: operation.explicitNumber,
			fragment: operation.fragment,
			bareIdOutput: operation.bareIdOutput,
		}));
}

/**
 * True when every detected feedback write in the commands edits existing
 * feedback — so no new feedback identity could have been created. Used by
 * restart reconciliation to clear spurious new-publication captures recorded
 * by pre-fix observers for edit commands.
 */
export function isEditOnlyPublicationActivity(commands: string[]): boolean {
	const operations = detectPublicationOperationsInternal(commands);
	return operations.length > 0 && operations.every((operation) => operation.edit);
}

function detectPublicationOperationsInternal(
	commands: string[],
	onPublication?: (operation: RawPublicationOperation, evidence: PublicationEvidence | undefined) => void,
): RawPublicationOperation[] {
	const operations: RawPublicationOperation[] = [];
	const seen = new Set<string>();
	const push = (operation: RawPublicationOperation): void => {
		const shape = `${operation.operation}|${operation.kind}|${operation.explicitRepository}|${operation.explicitNumber}|${operation.fragment}`;
		if (seen.has(shape)) {
			return;
		}
		seen.add(shape);
		operations.push(operation);
	};
	const visit = (fragment: string, depth: number, literalFile?: LiteralBodyFile): void => {
		// Backslash-newline continuations join physical lines into one command.
		const fragmentTokens = tokenizeCommandFragment(fragment.replace(LINE_CONTINUATION_PATTERN, " "));
		// `bash -c '<script>'` (possibly itself wrapped): detect inside the
		// inline script rather than silently ignoring it.
		const script = depth < MAX_SHELL_WRAP_DEPTH ? shellInlineScript(fragmentTokens) : null;
		if (script !== null) {
			visitScript(script, depth + 1);
			return;
		}
		const tokens = ghInvocation(fragmentTokens);
		if (tokens !== null) {
			detectGhOperation(tokens, fragment, (operation) => {
				push(operation);
				if (!operation.edit && onPublication) {
					onPublication(operation, publicationEvidence(operation, tokens, literalFile));
				}
			});
		}
	};
	const visitScript = (script: string, depth: number): void => {
		let literalFile: LiteralBodyFile | undefined;
		for (const fragment of splitShellFragments(script, (body) => {
			if (body.kind === "literal-file") {
				literalFile = body;
				return;
			}
			// The body of `bash <<'EOF'` really runs, so its writes count exactly
			// like the inline script of `bash -c '<script>'`.
			if (depth < MAX_SHELL_WRAP_DEPTH) {
				visitScript(body.body, depth + 1);
			}
		})) {
			visit(fragment, depth, literalFile);
			literalFile = undefined;
		}
	};
	for (const command of commands) visitScript(command, 0);
	return operations;
}

const LINE_CONTINUATION_PATTERN = /\\\r?\n/g;

/** The literal text of a `cat > path <<EOF` heredoc, consumed by a later `--body-file`. */
interface LiteralBodyFile {
	kind: "literal-file";
	path: string;
	body: string;
}

/** The script of a `bash <<EOF` heredoc, whose own `gh` writes really run. */
interface ShellScriptBody {
	kind: "shell-script";
	body: string;
}

/** What a skipped heredoc body is still worth to detection. */
type HereDocBody = LiteralBodyFile | ShellScriptBody;

interface HereDoc {
	delimiter: string;
	stripTabs: boolean;
	literalFilePath?: string;
	shellScript: boolean;
}

/**
 * Splits a shell command line into fragments at `&&`, `||`, `;`, `|` and
 * newlines, but never inside quotes or at a backslash-escaped character, so
 * a multi-line command (`\` continuations, a quoted multi-line GraphQL
 * query or body) stays one fragment. Fragments keep their original text so
 * they can be matched against per-fragment command results.
 *
 * A heredoc body is never treated as command text: an agent's Markdown comment
 * body is data, and its unmatched apostrophes would otherwise open a quote that
 * swallows the real write after the terminator. Each body is still reported
 * through `onHereDoc` when it carries meaning (see `HereDocBody`).
 */
function* splitShellFragments(command: string, onHereDoc: (body: HereDocBody) => void): Generator<string> {
	const hereDocs: HereDoc[] = [];
	let start = 0;
	let quote: "'" | '"' | null = null;
	let index = 0;
	while (index < command.length) {
		const char = command[index] ?? "";
		const next = command[index + 1] ?? "";
		if (quote !== null) {
			if (quote === '"' && char === "\\") {
				index += 2;
				continue;
			}
			if (char === quote) {
				quote = null;
			}
			index += 1;
			continue;
		}
		if (char === "\\") {
			// Escaped character, including a `\` line continuation (CRLF too).
			index += next === "\r" && command[index + 2] === "\n" ? 3 : 2;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			index += 1;
			continue;
		}
		if (char === "<" && next === "<" && command[index + 2] !== "<" && command[index - 1] !== "<") {
			const header = /^<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|([\w.-]+))(?=[ \t\r\n;|&]|$)/.exec(command.slice(index));
			if (header) {
				const prefix = command.slice(start, index).trim();
				const literalFilePath = header[2] ? /^cat[ \t]+>[ \t]*([/\w.-]+)$/.exec(prefix)?.[1] : undefined;
				const headerEnd = index + header[0].length;
				const headerLineEnd = command.indexOf("\n", headerEnd);
				const headerTail = command.slice(headerEnd, headerLineEnd === -1 ? command.length : headerLineEnd);
				hereDocs.push({
					delimiter: header[3] ?? header[4],
					stripTabs: header[1] === "-",
					literalFilePath,
					shellScript: feedsShell(prefix) || pipesIntoShell(headerTail),
				});
				index += header[0].length;
				continue;
			}
		}
		let operatorLength = 0;
		if (char === "\n" || char === ";") {
			operatorLength = 1;
		} else if (char === "\r" && next === "\n") {
			operatorLength = 2;
		} else if (char === "&" && next === "&") {
			operatorLength = 2;
		} else if (char === "|") {
			operatorLength = next === "|" ? 2 : 1;
		}
		if (operatorLength > 0) {
			const fragment = command.slice(start, index).trim();
			if (fragment) yield fragment;
			index += operatorLength;
			if ((char === "\n" || char === "\r") && hereDocs.length > 0) {
				index = consumeHereDocBodies(command, index, hereDocs, onHereDoc);
				hereDocs.length = 0;
			}
			start = index;
			continue;
		}
		index += 1;
	}
	const tail = command.slice(start).trim();
	if (tail) yield tail;
}

/**
 * Skips the bodies of the heredocs opened on the line that just ended and
 * reports every body that still carries meaning for detection (see
 * `HereDocBody`). When no delimiter is found the command was cut off mid-heredoc,
 * so the body runs to the end of the text.
 */
function consumeHereDocBodies(
	command: string,
	from: number,
	hereDocs: readonly HereDoc[],
	onHereDoc: (body: HereDocBody) => void,
): number {
	let index = from;
	for (const hereDoc of hereDocs) {
		const bodyStart = index;
		let bodyEnd = command.length;
		let terminated = false;
		while (index < command.length) {
			const newline = command.indexOf("\n", index);
			const lineEnd = newline === -1 ? command.length : newline;
			const line = command.slice(index, lineEnd).replace(/\r$/, "");
			const nextLine = Math.min(lineEnd + 1, command.length);
			if ((hereDoc.stripTabs ? line.replace(/^\t+/, "") : line) === hereDoc.delimiter) {
				bodyEnd = index;
				index = nextLine;
				terminated = true;
				break;
			}
			index = nextLine;
		}
		const rawBody = command.slice(bodyStart, bodyEnd);
		const body = hereDoc.stripTabs ? rawBody.replace(/^\t+/gm, "") : rawBody;
		// A `cat > path` body only identifies one file when it ended where expected
		// and is the sole pending heredoc: otherwise the text could be a truncated
		// capture or belong to another body, and a wrong digest would silently
		// reject a real match. A shell runs whatever it is handed, so a cut-off
		// script body is still worth reading for the writes it contains.
		if (terminated && hereDoc.literalFilePath !== undefined && hereDocs.length === 1) {
			onHereDoc({ kind: "literal-file", path: hereDoc.literalFilePath, body });
		} else if (hereDoc.shellScript) {
			onHereDoc({ kind: "shell-script", body });
		}
	}
	return index;
}

/**
 * True when a heredoc is a shell's own script rather than data: `bash <<'EOF'`,
 * `sh -s << EOF`, `env zsh <<EOF`. Such a body really executes, so its writes
 * must be detected even though the body is skipped as command text. A `bash -c
 * '<script>' <<EOF` is excluded: there the heredoc is only stdin, and the script
 * that runs is the inline one, which `shellInlineScript` already reports.
 */
function feedsShell(prefix: string): boolean {
	const tokens = tokenizeCommandFragment(prefix);
	if (shellInlineScript(tokens) !== null) {
		return false;
	}
	return tokens.some((token) => SHELL_COMMANDS.has(commandBasename(token)));
}

/**
 * True when the rest of the heredoc header line pipes the body into a shell
 * (`cat <<'SH' | bash`), which runs it the same way `bash <<'SH'` does.
 */
function pipesIntoShell(headerTail: string): boolean {
	return /\|[ \t]*(?:(?:env|sudo)[ \t]+)?(?:[\w.-]+\/)*(?:bash|sh|zsh|dash)(?=[ \t;&|]|$)/.test(headerTail);
}

/** A digest is evidence only when the body was literal or supplied by a preceding literal heredoc. */
function publicationEvidence(
	operation: RawPublicationOperation,
	tokens: string[],
	file?: LiteralBodyFile,
): PublicationEvidence | undefined {
	if (operation.kind === null || operation.explicitRepository === null || operation.explicitNumber === null) return;
	const api = operation.operation === "gh api";
	const bodyFlag = api ? /^(?:-f|-F|--raw-field|--field)$/ : /^(?:-b|--body|-F|--body-file)$/;
	const fields = tokens.flatMap((token, index) => (bodyFlag.test(token) ? [{ token, value: tokens[index + 1] }] : []));
	const bodies = fields.filter(({ value }) => !api || value?.startsWith("body="));
	if (bodies.length !== 1 || (api && tokens.some((arg) => arg === "--input" || arg.startsWith("--input=")))) return;

	const { token, value } = bodies[0];
	const bodyValue = api ? value?.slice("body=".length) : value;
	if (bodyValue === undefined) return;
	const readsFile = api
		? (token === "-F" || token === "--field") && bodyValue.startsWith("@")
		: token === "-F" || token === "--body-file";
	let body: string;
	if (readsFile) {
		const path = api ? bodyValue.slice(1) : bodyValue;
		if (file?.path !== path) return;
		body = file.body;
	} else {
		// Reject substitutions and escapes rather than guessing what the shell sent.
		if (/[$`\\]/.test(operation.fragment)) return;
		body = bodyValue;
	}
	if (!body.trim()) return;

	let replyToId: number | null = null;
	if (operation.kind === "inline") {
		const endpointParent = tokens.map((arg) => /\/comments\/(\d+)\/replies$/.exec(arg)?.[1]).find(Boolean);
		const fieldParents = fields.flatMap(({ value }) => {
			const match = /^in_reply_to=(\d+)$/.exec(value ?? "");
			return match ? [match[1]] : [];
		});
		const parents = new Set([...(endpointParent ? [endpointParent] : []), ...fieldParents]);
		if (parents.size !== 1) return;
		replyToId = Number([...parents][0]);
		if (!Number.isSafeInteger(replyToId) || replyToId <= 0) return;
	}
	return { bodyDigest: createHash("sha256").update(body.trim(), "utf8").digest("hex"), replyToId };
}

/**
 * The `gh` invocation inside a possibly wrapped fragment (`timeout 30 gh`,
 * `env X=1 gh`, `command gh`, `sudo gh`, `/usr/bin/gh`, ...): the tokens from
 * the first token whose basename is `gh`, normalized to start with "gh".
 */
function ghInvocation(tokens: string[]): string[] | null {
	const index = tokens.findIndex((token) => commandBasename(token) === "gh");
	return index === -1 ? null : ["gh", ...tokens.slice(index + 1)];
}

/** The inline script of a (possibly wrapped) `bash|sh|zsh|dash -c '<script>'`, if any. */
function shellInlineScript(tokens: string[]): string | null {
	const shellIndex = tokens.findIndex((token) => SHELL_COMMANDS.has(commandBasename(token)));
	if (shellIndex === -1) {
		return null;
	}
	for (let i = shellIndex + 1; i < tokens.length; i += 1) {
		const token = tokens[i] ?? "";
		if (!token.startsWith("-")) {
			return null;
		}
		// `-c`, or combined short options such as `-lc` / `-ec`.
		if (/^-[a-z]*c[a-z]*$/.test(token)) {
			return tokens[i + 1] ?? null;
		}
	}
	return null;
}

function commandBasename(token: string): string {
	return token.slice(token.lastIndexOf("/") + 1);
}

/** Classifies one `gh ...` invocation (tokens start with "gh") and records any publication operation. */
function detectGhOperation(
	tokens: string[],
	fragment: string,
	push: (operation: RawPublicationOperation) => void,
): void {
	const group = tokens[1] ?? "";
	if (group === "pr") {
		const action = tokens[2] ?? "";
		if (action === "comment") {
			if (tokens.slice(3).includes("--web")) {
				return;
			}
			const selection = readPrSelection(tokens, 3);
			push({
				operation: "gh pr comment",
				kind: "conversation",
				explicitRepository: selection.repository,
				explicitNumber: selection.number,
				fragment,
				bareIdOutput: false,
				edit: false,
			});
		} else if (action === "review" && isPublishingReview(tokens.slice(3))) {
			if (tokens.slice(3).includes("--web")) {
				return;
			}
			const selection = readPrSelection(tokens, 3);
			push({
				operation: "gh pr review",
				kind: "review",
				explicitRepository: selection.repository,
				explicitNumber: selection.number,
				fragment,
				bareIdOutput: false,
				edit: false,
			});
		}
	} else if (group === "api") {
		let i = 2;
		let method: string | null = null;
		let hasPayload = false;
		let endpoint: string | null = null;
		/** The `--jq`/`-q` filter expression, when present. */
		let jqExpression: string | null = null;
		// `gh api [METHOD] ENDPOINT [flags]`: real gh takes the method
		// via flags, so scan from the token after "api".
		while (i < tokens.length) {
			const token = tokens[i] ?? "";
			if (token.startsWith("--") && token.includes("=")) {
				// `--flag=value` form: consumes itself.
				const flag = token.slice(0, token.indexOf("="));
				if (flag === "--method") {
					method = token.slice("--method=".length).toUpperCase();
				} else if (GH_API_PAYLOAD_FLAGS.has(flag)) {
					hasPayload = true;
				} else if (flag === "--jq") {
					jqExpression = stripMatchingQuotes(token.slice(token.indexOf("=") + 1));
				}
				i += 1;
				continue;
			}
			if (token === "-X" || token === "--method") {
				method = (tokens[i + 1] ?? "").toUpperCase() || method;
				i += 2;
				continue;
			}
			if (token.startsWith("-X") && token.length > 2) {
				method = token.slice(2).toUpperCase();
				i += 1;
				continue;
			}
			if (/^-[fF]./.test(token)) {
				// Attached short payload flag (`-fbody=x`, `-Fbody=@file`).
				hasPayload = true;
				i += 1;
				continue;
			}
			if (GH_API_VALUE_FLAGS.has(token)) {
				if (GH_API_PAYLOAD_FLAGS.has(token)) {
					hasPayload = true;
				}
				if (token === "--jq" || token === "-q") {
					jqExpression = stripMatchingQuotes(tokens[i + 1] ?? null);
				}
				i += 2;
				continue;
			}
			if (token.startsWith("-")) {
				// Valueless flags (`--paginate`, `--silent`, `--slurp`, `--help`, ...).
				i += 1;
				continue;
			}
			if (endpoint === null) {
				endpoint = token;
			}
			i += 1;
		}
		const effective = method ?? (hasPayload ? "POST" : "GET");
		if (!endpoint || !GH_API_WRITE_METHODS.has(effective)) {
			return;
		}
		const normalizedEndpoint = endpoint.replace(/^\/+/, "");
		if (normalizedEndpoint === "graphql") {
			// GraphQL calls cannot publish REST comment identities.
			// Only a query carrying a comment-creating mutation is a
			// recognized (unattributable, kind null) publication; a
			// query not present in the command text (e.g. an
			// `--input` file) cannot be ruled out and is treated the
			// same way. Read and other-mutation calls stay ignored.
			const inlineQuery = tokens
				.map((token) => token.replace(/^(--field=|--raw-field=|-[fF])/, ""))
				.find((token) => token.startsWith("query="));
			// `query=@file` reads the query from a file, which cannot be ruled out.
			const createsFeedback =
				inlineQuery === undefined ||
				inlineQuery.startsWith("query=@") ||
				GRAPHQL_FEEDBACK_MUTATION_PATTERN.test(inlineQuery);
			if (createsFeedback) {
				const repoFlag = tokens.findIndex((token) => token === "-R" || token === "--repo");
				push({
					operation: "gh api graphql",
					kind: null,
					explicitRepository: repoFlag !== -1 ? (tokens[repoFlag + 1] ?? null) : null,
					explicitNumber: null,
					fragment,
					bareIdOutput: false,
					edit: false,
				});
			}
			return;
		}
		const parsed = parseApiWriteEndpoint(normalizedEndpoint);
		const repoMatch = /^repos\/([^/]+)\/([^/]+)/.exec(normalizedEndpoint);
		// gh fills `{owner}/{repo}` (and `:owner/:repo`) from the current
		// repository: that is an implicit selector, not an explicit one.
		const explicitRepository =
			repoMatch && !GH_REPO_PLACEHOLDERS.has(repoMatch[1]) && !GH_REPO_PLACEHOLDERS.has(repoMatch[2])
				? `${repoMatch[1]}/${repoMatch[2]}`
				: null;
		const numberMatch = /\/(\d+)\/(comments|reviews)/.exec(normalizedEndpoint);
		if (!parsed) {
			// A write to an endpoint that cannot create PR feedback
			// (labels, requested_reviewers, ...): no feedback identity
			// can be published, so the write is not a publication.
			return;
		}
		// Edits of existing feedback (…/issues/comments/C, …/pulls/comments/C,
		// …/pulls/N/reviews/R) create no new identity and must not open a
		// new-publication capture. They are pushed with `edit: true` so
		// restart reconciliation can detect edit-only activity and clear
		// spurious pre-fix captures; `detectPublicationOperations` filters
		// them out of publications, and their output (the updated object or
		// a filtered field) never registers.
		push({
			operation: "gh api",
			kind: parsed.kind,
			explicitRepository,
			explicitNumber: numberMatch ? Number.parseInt(numberMatch[1], 10) : null,
			fragment,
			// Only the exact `--jq '.id'`/`-q '.id'` filter makes the result
			// lines bare database ids attributable to this write.
			bareIdOutput: jqExpression === ".id",
			edit: parsed.edit,
		});
	}
}

function sameTarget(left: PrPublicationTarget | null, right: PrPublicationTarget | null): boolean {
	return (
		left !== null &&
		right !== null &&
		left.host === right.host &&
		// GitHub treats owner/repo case-insensitively.
		left.repository.toLowerCase() === right.repository.toLowerCase() &&
		left.number === right.number
	);
}

function matchLinked(
	linked: PrPublicationTarget[],
	repository: string | null,
	number: number | null,
): PrPublicationTarget | null {
	// GitHub treats owner/repo case-insensitively; linked repositories keep
	// the case of the pasted URL.
	const repo = repository === null ? null : repository.toLowerCase();
	if (repo !== null && number !== null) {
		const match = linked.find((target) => target.repository.toLowerCase() === repo && target.number === number);
		return match ?? null;
	}
	if (repo !== null) {
		const onRepo = linked.filter((target) => target.repository.toLowerCase() === repo);
		return onRepo.length === 1 ? onRepo[0] : null;
	}
	if (number !== null) {
		const byNumber = linked.filter((target) => target.number === number);
		return byNumber.length === 1 ? byNumber[0] : null;
	}
	// No explicit selector: only safe with exactly one linked PR (the
	// command's implicit selector targets that PR's branch).
	return linked.length === 1 ? linked[0] : null;
}

/**
 * True when every operation explicitly selected a target (repository and/or
 * number) and none of those explicit selections matches a linked PR.
 */
function isExplicitUnlinked(operations: PrPublicationOperation[], linked: PrPublicationTarget[]): boolean {
	return operations.every(
		(operation) =>
			(operation.explicitRepository !== null || operation.explicitNumber !== null) &&
			matchLinked(linked, operation.explicitRepository, operation.explicitNumber) === null,
	);
}

/**
 * Resolves the single tracked PR a tool call's write operations target.
 * Every operation must resolve to the same linked PR; otherwise the
 * publication cannot be attributed to one tracking record.
 */
export function resolvePublicationTarget(
	operations: PrPublicationOperation[],
	linked: PrPublicationTarget[],
): PrPublicationTarget | null {
	if (operations.length === 0) {
		return null;
	}
	const resolved = operations.map((operation) =>
		matchLinked(linked, operation.explicitRepository, operation.explicitNumber),
	);
	if (resolved.some((target) => target === null)) {
		return null;
	}
	return resolved.every((target) => sameTarget(target, resolved[0])) ? resolved[0] : null;
}
export interface PrPublicationOutputResult {
	status: "published" | "failed" | "uncertain";
	identities: PrPublishedIdentity[];
	reason: string | null;
}

function findBalancedBrace(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const char = text[i] ?? "";
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (char === "\\") {
				escaped = true;
			} else if (char === '"') {
				inString = false;
			}
			continue;
		}
		if (char === '"') {
			inString = true;
		} else if (char === "{") {
			depth += 1;
		} else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return -1;
}

/** True when an already-trimmed reply opens as a JSON object whose brace never closes. */
function isTruncatedJsonObject(trimmed: string): boolean {
	return trimmed.startsWith("{") && findBalancedBrace(trimmed, 0) < 0;
}

/**
 * A REST reply cut off mid-body: it opens as a JSON object whose brace never
 * closes. Everything after the opening brace is then either nested inside that
 * document or inside its unterminated string, so no later byte can be evidence
 * on its own — a `diff_hunk` containing `() => {}` must not look like objects.
 */
function isTruncatedJsonDocument(text: string): boolean {
	return isTruncatedJsonObject(text.trim());
}

/** Top-level JSON objects embedded in tool output (parse failures skipped). */
function extractJsonObjects(text: string): Array<Record<string, unknown>> {
	const results: Array<Record<string, unknown>> = [];
	for (let i = 0; i < text.length && results.length < 8; i += 1) {
		if (text[i] !== "{") {
			continue;
		}
		const end = findBalancedBrace(text, i);
		if (end < 0) {
			// A truncated document never closes, so nothing scanned after its first
			// brace can be a top-level object; rescanning its body invented objects
			// out of diff hunks such as `() => {}`.
			break;
		}
		try {
			const parsed: unknown = JSON.parse(text.slice(i, end + 1));
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				results.push(parsed as Record<string, unknown>);
			}
		} catch {
			// Not a JSON document; keep scanning.
		}
		i = end;
	}
	return results;
}

function readString(record: Record<string, unknown>, key: string): string | null {
	const value = record[key];
	return typeof value === "string" ? value : null;
}

function readPositiveInt(record: Record<string, unknown>, key: string): number | null {
	const value = record[key];
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * A truncated REST reply can retain its complete identity header before a
 * large diff_hunk is cut mid-string. Read only complete, leading scalar
 * header fields; never scan quoted bodies, nested objects, or arrays for ids.
 */
function readTruncatedApiResponseHeader(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!isTruncatedJsonObject(trimmed)) return null;
	const header: Record<string, unknown> = {};
	const allowed = new Set(["url", "id", "pull_request_review_id", "node_id"]);
	let rest = trimmed.slice(1);
	for (let index = 0; index <= allowed.size; index++) {
		// Both key and value must be complete JSON scalars followed by a comma.
		const field = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*"|[0-9]+)\s*,/.exec(rest);
		if (!field) break;
		try {
			const key: unknown = JSON.parse(field[1] ?? "null");
			if (typeof key !== "string" || !allowed.has(key)) break;
			if (Object.hasOwn(header, key)) return null;
			header[key] = JSON.parse(field[2] ?? "null");
		} catch {
			return null;
		}
		rest = rest.slice(field[0].length);
	}
	return readPositiveInt(header, "id") !== null && readString(header, "url") !== null ? header : null;
}

/**
 * Maps one attributable GitHub API response object to published identities.
 * The object must carry the target repository/PR in its URL fields; error
 * responses (`{"message": ...}` with no id) are recognized as failures.
 */
function mapApiResponseIdentity(
	object: Record<string, unknown>,
	target: PrPublicationTarget | null,
): { kind: "identities" | "error"; identities: PrPublishedIdentity[] } {
	if (target === null) {
		return { kind: "identities", identities: [] };
	}
	const id = readPositiveInt(object, "id");
	// Prefer html_url: the `url` field of an API comment object is a
	// comment endpoint URL (`.../issues/comments/<id>`) that does not carry
	// the PR number.
	const url = readString(object, "html_url") ?? readString(object, "url");
	const issueUrl = readString(object, "issue_url");
	const pullRequestUrl = readString(object, "pull_request_url");
	const path = object.path;
	const diffHunk = object.diff_hunk;
	const state = object.state;
	const hasTarget = (value: string | null): boolean => {
		if (!value) {
			return false;
		}
		// Handles both `https://github.com/O/R/...` and
		// `https://api.github.com/repos/O/R/...` URL forms.
		const repoMatch = /(?:api\.)?github\.com(?:\/repos)?\/([^/\s?#]+)\/([^/\s?#]+)/.exec(value);
		const repo = repoMatch ? `${repoMatch[1]}/${repoMatch[2]}` : null;
		const numberMatch = /(?:\/pull|\/pulls|\/issues)\/(\d+)/.exec(value);
		const number = numberMatch ? Number.parseInt(numberMatch[1], 10) : null;
		// GitHub treats owner/repo case-insensitively.
		return repo !== null && repo.toLowerCase() === target.repository.toLowerCase() && number === target.number;
	};
	if (id === null) {
		// API error response (or something without an identity).
		return { kind: typeof object.message === "string" ? "error" : "identities", identities: [] };
	}
	if (issueUrl !== null && hasTarget(issueUrl) && (url === null || hasTarget(url))) {
		return { kind: "identities", identities: [{ kind: "conversation", id }] };
	}
	if (pullRequestUrl !== null && hasTarget(pullRequestUrl)) {
		if (path !== undefined && diffHunk !== undefined) {
			return { kind: "identities", identities: [{ kind: "inline", id }] };
		}
		if (typeof state === "string") {
			// A submitted review response: the review itself plus every
			// inline comment it returned. Real `POST /pulls/N/reviews`
			// responses carry no `comments` array, so it is optional.
			const identities: PrPublishedIdentity[] = [{ kind: "review", id }];
			const comments = object.comments;
			if (Array.isArray(comments)) {
				for (const comment of comments) {
					if (comment !== null && typeof comment === "object" && !Array.isArray(comment)) {
						const commentId = readPositiveInt(comment as Record<string, unknown>, "id");
						if (commentId !== null) {
							identities.push({ kind: "inline", id: commentId });
						}
					}
				}
			}
			return { kind: "identities", identities };
		}
	}
	// A URL for the target PR but an unrecognized shape: do not guess.
	return { kind: "identities", identities: [] };
}

/**
 * An explicit `gh api` write pinned to the target PR. Both the filtered-response
 * mapping and the repeated-write acceptance ask with this helper, so neither can
 * widen (or narrow) the set of writes the other treats as attributable.
 */
function isExplicitTargetApiWrite(
	operation: PrPublicationOperation | undefined,
	target: PrPublicationTarget,
): operation is PrPublicationOperation & { kind: PrPublishedIdentityKind } {
	return (
		operation !== undefined &&
		operation.operation === "gh api" &&
		operation.kind !== null &&
		operation.explicitRepository?.toLowerCase() === target.repository.toLowerCase() &&
		operation.explicitNumber === target.number
	);
}

/**
 * A filtered REST response can retain only {id, url}. Comment API URLs do
 * not carry the PR number, so require one explicit, target-matching REST
 * write as well as a matching response repository, kind and database id.
 * Full responses with contradictory target fields must not use this fallback.
 */
function mapFilteredApiResponseIdentity(
	object: Record<string, unknown>,
	operations: PrPublicationOperation[],
	target: PrPublicationTarget | null,
): PrPublishedIdentity | null {
	if (target === null || target.host !== "github.com" || operations.length !== 1) {
		return null;
	}
	const operation = operations[0];
	if (
		!isExplicitTargetApiWrite(operation, target) ||
		["html_url", "issue_url", "pull_request_url"].some((key) => key in object)
	) {
		return null;
	}
	const id = readPositiveInt(object, "id");
	const rawUrl = readString(object, "url");
	if (id === null || rawUrl === null) {
		return null;
	}
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return null;
	}
	if (
		url.protocol !== "https:" ||
		url.host !== "api.github.com" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		return null;
	}
	const match = /^\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(url.pathname);
	if (!match || `${match[1]}/${match[2]}`.toLowerCase() !== target.repository.toLowerCase()) {
		return null;
	}
	const expectedPath =
		operation.kind === "conversation"
			? `issues/comments/${id}`
			: operation.kind === "inline"
				? `pulls/comments/${id}`
				: `pulls/${target.number}/reviews/${id}`;
	return match[3] === expectedPath ? { kind: operation.kind, id } : null;
}

/**
 * Returns comment/review URLs printed by `gh pr comment` / `gh pr review`,
 * validated against the target PR. The fragment anchors are the GitHub
 * database ids (`#issuecomment-<issue comment id>`, `#discussion_r<review
 * comment id>`, `#pullrequestreview-<review id>`), so each form is only
 * accepted under its own kind — a reviewer's inline URL never registers as
 * a conversation identity or vice versa.
 */
function extractUrlIdentities(
	text: string,
	operations: PrPublicationOperation[],
	target: PrPublicationTarget | null,
): PrPublishedIdentity[] {
	if (target === null) {
		return [];
	}
	const identities: PrPublishedIdentity[] = [];
	const kinds = new Set(
		operations.map((operation) => operation.kind).filter((kind): kind is PrPublishedIdentityKind => kind !== null),
	);
	if (kinds.has("conversation")) {
		const pattern = /https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/discussions\/|#issuecomment-)(\d+)/g;
		for (const match of text.matchAll(pattern)) {
			if (
				match[1] === target.host &&
				`${match[2]}/${match[3]}`.toLowerCase() === target.repository.toLowerCase() &&
				Number.parseInt(match[4], 10) === target.number
			) {
				identities.push({ kind: "conversation", id: Number.parseInt(match[5], 10) });
			}
		}
	}
	if (kinds.has("inline")) {
		const pattern = /https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)#discussion_r(\d+)/g;
		for (const match of text.matchAll(pattern)) {
			if (
				match[1] === target.host &&
				`${match[2]}/${match[3]}`.toLowerCase() === target.repository.toLowerCase() &&
				Number.parseInt(match[4], 10) === target.number
			) {
				identities.push({ kind: "inline", id: Number.parseInt(match[5], 10) });
			}
		}
	}
	if (kinds.has("review")) {
		const pattern = /https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:#pullrequestreview-|\/reviews\/)(\d+)/g;
		for (const match of text.matchAll(pattern)) {
			if (
				match[1] === target.host &&
				`${match[2]}/${match[3]}`.toLowerCase() === target.repository.toLowerCase() &&
				Number.parseInt(match[4], 10) === target.number
			) {
				identities.push({ kind: "review", id: Number.parseInt(match[5], 10) });
			}
		}
	}
	return identities;
}

function hasClearFailureEvidence(output: string | null, error: string | null): boolean {
	const candidates = [output, error].filter((value): value is string => value !== null && value.trim().length > 0);
	if (candidates.length === 0) {
		return false;
	}
	// Anchored: a word like "GraphQL" in an echoed command or body is not a failure.
	const pattern = /^\s*(?:gh: |HTTP [45]\d\d|GraphQL: )/i;
	return candidates.some((value) => pattern.test(value));
}

/** A Cline command-tool structured result entry: `{query, result, success}`. */
function isCommandResultEntry(object: Record<string, unknown>): boolean {
	return typeof object.query === "string" && typeof object.success === "boolean" && "result" in object;
}

/**
 * The write operations inside the matched evidence scope. When structured
 * entries matched, only operations whose fragment appears in a matched
 * entry's query count; otherwise (plain output, or the restart-recovery
 * path with no fragment) every operation counts.
 */
function scopedWriteOperations(
	operations: PrPublicationOperation[],
	matched: Array<Record<string, unknown>>,
	writeFragments: string[],
): PrPublicationOperation[] {
	if (writeFragments.length === 0) {
		return operations;
	}
	const scopeFragments =
		matched.length > 0
			? writeFragments.filter((fragment) =>
					matched.some((entry) => typeof entry.query === "string" && entry.query.includes(fragment)),
				)
			: writeFragments;
	return operations.filter((operation) => scopeFragments.includes(operation.fragment));
}

/**
 * The bare positive safe-integer lines of the evidence — exactly what
 * `--jq '.id'`-filtered writes print (one line per successful write).
 * Returns null when the evidence carries any other non-empty line, so
 * mixed output can never be mistaken for a bare id list.
 */
function collectBareIdLines(texts: string[]): number[] | null {
	const ids: number[] = [];
	for (const text of texts) {
		for (const line of text.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) {
				continue;
			}
			if (!/^\d+$/.test(trimmed)) {
				return null;
			}
			const id = Number.parseInt(trimmed, 10);
			if (!Number.isSafeInteger(id) || id <= 0) {
				return null;
			}
			ids.push(id);
		}
	}
	return ids;
}

/**
 * A jq projection can emit the same response more than once. Accept only
 * one explicit write with a single, identical validated identity in every
 * object. Never infer identity from arbitrary strings or mixed listings.
 */
function resolveRepeatedPublicationIdentity(
	objects: Record<string, unknown>[],
	operations: PrPublicationOperation[],
	target: PrPublicationTarget | null,
): PrPublishedIdentity | null {
	const operation = operations[0];
	if (
		objects.length < 2 ||
		target === null ||
		operations.length !== 1 ||
		!isExplicitTargetApiWrite(operation, target)
	) {
		return null;
	}
	let identity: PrPublishedIdentity | null = null;
	for (const object of objects) {
		const mapped = mapApiResponseIdentity(object, target);
		if (mapped.kind === "error") return null;
		let current = mapped.identities.length === 1 ? mapped.identities[0] : null;
		if (mapped.identities.length === 0) {
			current = mapFilteredApiResponseIdentity(object, operations, target);
			// A filtered response may retain the canonical HTML URL instead
			// of the REST URL. Require the top-level id to agree with it.
			if (current === null && !["issue_url", "pull_request_url", "url", "comments"].some((key) => key in object)) {
				const id = readPositiveInt(object, "id");
				const htmlUrl = readString(object, "html_url");
				if (id !== null && htmlUrl !== null) {
					const anchor =
						operation.kind === "inline"
							? `discussion_r${id}`
							: operation.kind === "conversation"
								? `issuecomment-${id}`
								: `pullrequestreview-${id}`;
					const expected = `https://${target.host}/${target.repository}/pull/${target.number}#${anchor}`;
					if (htmlUrl.toLowerCase() === expected.toLowerCase()) {
						current = { kind: operation.kind, id };
					}
				}
			}
		}
		if (!current || current.kind !== operation.kind) return null;
		if (identity && prPublishedIdentityKey(identity) !== prPublishedIdentityKey(current)) return null;
		identity = current;
	}
	return identity;
}

const MULTI_OBJECT_UNCERTAINTY_REASON =
	"The output contained several GitHub objects; the published identity could not be confirmed.";
/**
 * The evidence lines are bare numerics that do not line up with the
 * publication writes (count mismatch, mixed kinds, partial failure): never
 * guess which id belongs to which write.
 */
const BARE_ID_UNCERTAINTY_REASON =
	"The bare numeric output does not match the publication writes; the published identity could not be confirmed.";

/**
 * Resolves a recognized write's tool output to exact published identities.
 * Identities come only from attributable API responses or returned URLs for
 * the resolved target, tied to the write invocation: when the output is a
 * structured per-fragment command result, only the result(s) whose query is
 * a write fragment contribute, so a read fragment in the same tool call can
 * never register identities. Multiple objects remain uncertain unless they
 * all prove the same identity for one explicit write. A clear API/CLI failure means
 * nothing was published; anything else is explicit uncertainty.
 */
export function resolvePublicationOutput(input: {
	operations: PrPublicationOperation[];
	target: PrPublicationTarget | null;
	output: string | null;
	error: string | null;
}): PrPublicationOutputResult {
	const text = input.output ?? "";
	const writeFragments = input.operations
		.map((operation) => operation.fragment)
		.filter((fragment) => fragment.length > 0);
	// Scope the evidence to the write fragment(s). A structured per-fragment
	// result array reduces to the write fragment's own result(s); plain
	// output is used as-is (also the restart-recovery path, where the
	// fragment is not known and the multi-object guard below still applies).
	const entries = extractJsonObjects(text).filter(isCommandResultEntry);
	const matched =
		entries.length > 0 && writeFragments.length > 0
			? entries.filter((entry) => {
					const query = typeof entry.query === "string" ? entry.query : "";
					// The entry's query must contain the write fragment: a read
					// fragment that prefixes the write must not contribute.
					return writeFragments.some((fragment) => query.includes(fragment));
				})
			: [];
	// Structured output: only the entries' results are evidence, never their
	// `query` (the echoed command text, bodies included). When no entry
	// matches a write fragment (e.g. restart recovery, or an inner fragment
	// of a wrapped command), every entry's result is evidence.
	const evidenceEntries = matched.length > 0 ? matched : entries;
	const candidateTexts: string[] = [];
	for (const entry of evidenceEntries) {
		const result = entry.result;
		if (typeof result === "string") {
			candidateTexts.push(result);
		} else if (result !== null && typeof result === "object") {
			candidateTexts.push(JSON.stringify(result));
		}
	}
	if (entries.length === 0) {
		candidateTexts.push(text);
	}
	const collected: PrPublishedIdentity[] = [];
	let sawError = false;
	let identityObjects = 0;
	let totalObjects = 0;
	let responseObject: Record<string, unknown> | null = null;
	const responseObjects: Record<string, unknown>[] = [];
	for (const candidate of candidateTexts) {
		const objects = extractJsonObjects(candidate);
		totalObjects += objects.length;
		responseObjects.push(...objects);
		for (const object of objects) {
			responseObject = object;
			const mapped = mapApiResponseIdentity(object, input.target);
			if (mapped.kind === "error") {
				sawError = true;
				continue;
			}
			if (mapped.identities.length > 0) {
				// One identity-bearing object per write operation: a listing
				// (several objects) is never registered.
				identityObjects += 1;
				collected.push(...mapped.identities);
			}
		}
	}
	const scopedOperations = scopedWriteOperations(input.operations, matched, writeFragments);
	if (
		totalObjects > 1 &&
		!sawError &&
		input.error === null &&
		!evidenceEntries.some((entry) => entry.success === false) &&
		(entries.length === 0 || matched.length === 1)
	) {
		const repeated = resolveRepeatedPublicationIdentity(responseObjects, scopedOperations, input.target);
		if (repeated) return { status: "published", identities: [repeated], reason: null };
	}
	if (identityObjects > 1) {
		return { status: "uncertain", identities: [], reason: MULTI_OBJECT_UNCERTAINTY_REASON };
	}
	// Bare numeric ids: a `gh api` write that explicitly filters its output
	// to the created item's database id (`--jq '.id'` / `-q '.id'`) prints
	// exactly one bare positive integer line per successful write. When
	// every scoped write does that and nothing else is in the evidence,
	// the line set is attributable exactly once per write; a mismatch is
	// explicit uncertainty, never a guess.
	if (input.target !== null && totalObjects === 0 && scopedOperations.length > 0) {
		const bareIdScope = scopedOperations.filter(
			(operation): operation is PrPublicationOperation & { kind: PrPublishedIdentityKind } =>
				operation.bareIdOutput && operation.kind !== null,
		);
		if (bareIdScope.length === scopedOperations.length) {
			const kinds = new Set(bareIdScope.map((operation) => operation.kind));
			const bareIds = collectBareIdLines(candidateTexts);
			if (bareIds !== null && bareIds.length === 0) {
				// No evidence lines at all: nothing to attribute; fall through
				// so the failure classification below still applies.
			} else if (bareIds !== null) {
				if (kinds.size === 1 && bareIds.length === bareIdScope.length) {
					const kind = bareIdScope[0]?.kind ?? null;
					if (kind !== null) {
						collected.push(...bareIds.map((id) => ({ kind, id })));
					}
				} else {
					// Count mismatch or mixed kinds among bare-numeric lines.
					return { status: "uncertain", identities: [], reason: BARE_ID_UNCERTAINTY_REASON };
				}
			} else if (kinds.size > 1) {
				// Mixed kinds: a bare id cannot be attributed to a kind.
				return { status: "uncertain", identities: [], reason: BARE_ID_UNCERTAINTY_REASON };
			} else if (
				matched.some((entry) => entry.success === true) &&
				matched.some((entry) => entry.success === false)
			) {
				// Partial failure across the scoped writes: some bare ids were
				// expected, but the evidence cannot show which writes published
				// — never guess, leave it visible.
				return { status: "uncertain", identities: [], reason: BARE_ID_UNCERTAINTY_REASON };
			}
			// bareIds is null (the lines carry extra, possibly failure text)
			// or empty (no evidence lines): fall through to the URL fallback
			// and failure checks below.
		}
	}
	if (
		collected.length === 0 &&
		totalObjects === 0 &&
		candidateTexts.length === 1 &&
		(entries.length === 0 || matched.length === 1) &&
		!sawError &&
		input.error === null &&
		!evidenceEntries.some((entry) => entry.success === false)
	) {
		const header = readTruncatedApiResponseHeader(candidateTexts[0] ?? "");
		const identity = header === null ? null : mapFilteredApiResponseIdentity(header, scopedOperations, input.target);
		if (identity) return { status: "published", identities: [identity], reason: null };
	}
	if (collected.length === 0) {
		// A multi-object output that yielded no identities is not safe for
		// the URL fallback (a listing's URLs are not the write's).
		if (totalObjects > 1) {
			return { status: "uncertain", identities: [], reason: MULTI_OBJECT_UNCERTAINTY_REASON };
		}
		const filteredIdentity =
			responseObject === null || sawError || evidenceEntries.some((entry) => entry.success === false)
				? null
				: mapFilteredApiResponseIdentity(responseObject, scopedOperations, input.target);
		if (filteredIdentity !== null) {
			return { status: "published", identities: [filteredIdentity], reason: null };
		}
		for (const candidate of candidateTexts) {
			// A truncated body is not evidence: its quoted text can name any URL.
			if (isTruncatedJsonDocument(candidate)) {
				continue;
			}
			collected.push(...extractUrlIdentities(candidate, input.operations, input.target));
		}
	}
	const deduped: PrPublishedIdentity[] = [];
	const seen = new Set<string>();
	for (const identity of collected) {
		const key = prPublishedIdentityKey(identity);
		if (!seen.has(key)) {
			seen.add(key);
			deduped.push(identity);
		}
	}
	if (deduped.length > 0) {
		return { status: "published", identities: deduped, reason: null };
	}
	const failureEvidence =
		entries.length === 0
			? hasClearFailureEvidence(input.output, input.error)
			: matched.length > 0
				? // Only the matched write entry's own result counts as failure
					// evidence; an unrelated failed read says nothing about the write.
					matched.some((entry) => entry.success === false) ||
					hasClearFailureEvidence(candidateTexts.join("\n"), input.error)
				: hasClearFailureEvidence(null, input.error);
	if (sawError || failureEvidence) {
		return { status: "failed", identities: [], reason: null };
	}
	return {
		status: "uncertain",
		identities: [],
		reason: "The publication output did not include the comment or review identity.",
	};
}

/**
 * Analyzes one implementation tool call for PR-feedback publications.
 * The started phase (recognized write, execution not yet complete)
 * establishes capture-pending without any identity claim. Without an
 * explicit `phase`, a null `output` means started; a finished call with no
 * output is still resolved (its error can prove a failure).
 */
export function analyzePrPublication(input: {
	toolName: string | null;
	commands: string[];
	phase?: "started" | "finished";
	output: string | null;
	error: string | null;
	linkedPullRequests: PrPublicationTarget[];
}): PrPublicationObservation {
	void input.toolName; // detection is command-based, like the PRLINK-0 gate
	const evidenceByWrite: Array<PublicationEvidence | undefined> = [];
	const operations = detectPublicationOperationsInternal(input.commands, (_operation, evidence) => {
		evidenceByWrite.push(evidence);
	}).filter((operation) => !operation.edit);
	const evidence = evidenceByWrite.length === 1 && operations.length === 1 ? evidenceByWrite[0] : undefined;
	if (operations.length === 0) {
		return {
			status: "none",
			target: null,
			explicitUnlinked: false,
			operation: null,
			kind: null,
			identities: [],
			reason: null,
		};
	}
	const target = resolvePublicationTarget(operations, input.linkedPullRequests);
	const primary = operations[0];
	if (target === null) {
		// An explicit selector that matches no linked PR demonstrably targets
		// another PR: no capture, no pause. An ambiguous selector (unquoted
		// numbers inside bodies, no selector with several linked PRs, ...)
		// is uncertain for every linked PR and must pause automation.
		const unlinked = isExplicitUnlinked(operations, input.linkedPullRequests);
		return {
			status: unlinked ? "none" : "uncertain",
			target: null,
			explicitUnlinked: unlinked,
			operation: primary.operation,
			kind: primary.kind,
			identities: [],
			reason: unlinked ? null : "Could not resolve which linked pull request the publication targets.",
		};
	}
	// A write whose endpoint cannot be attributed to a comment, review, or
	// inline reply can never yield identities from its output: an explicit
	// uncertainty even before execution finishes.
	if (operations.some((operation) => operation.kind === null)) {
		return {
			status: "uncertain",
			target,
			explicitUnlinked: false,
			operation: primary.operation,
			kind: primary.kind,
			identities: [],
			reason:
				"The gh api write targeted an endpoint that cannot be attributed to a PR comment, review, or inline reply.",
		};
	}
	if (input.phase === "started" || (input.phase === undefined && input.output === null)) {
		return {
			status: "pending",
			...(evidence ? { evidence } : {}),
			target,
			explicitUnlinked: false,
			operation: primary.operation,
			kind: primary.kind,
			identities: [],
			reason: null,
		};
	}
	const resolved = resolvePublicationOutput({
		operations,
		target,
		output: input.output,
		error: input.error,
	});
	return {
		status: resolved.status,
		...(evidence ? { evidence } : {}),
		target,
		explicitUnlinked: false,
		operation: primary.operation,
		kind: primary.kind,
		identities: resolved.identities,
		reason: resolved.reason,
	};
}
