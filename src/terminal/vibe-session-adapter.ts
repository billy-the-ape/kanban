// Mistral Vibe terminal launch adapter.
//
// This is deliberately a terminal-only integration for Vibe 3.2.9: it pins a
// durable UUID session, preserves Vibe's own provider/configuration, and does
// not claim a hook-based completion or automated delivery signal. Vibe has no
// read-only plan switch, and Kanban's interactive launch has no attachment
// argument, so those requests are refused rather than silently changed.
import { formatUnsupportedAgentLaunchError, getUnsupportedAgentLaunchOperations } from "../core/agent-capabilities";
import { hasCliOption, withPrompt } from "./agent-launch-helpers";
import type { AgentAdapterLaunchInput, AgentSessionAdapter, PreparedAgentLaunch } from "./agent-session-adapters";
import {
	createVibeSessionId,
	describeVibeCompatibility,
	ensureVibeSessionDir,
	getVibeTaskSessionDir,
	isValidVibeSessionId,
	normalizeVibeSessionId,
	probeVibeVersion,
	VIBE_CWD_ENV,
	VIBE_SESSION_LOGGING_ENABLED_ENV,
	VIBE_SESSION_LOGGING_PREFIX_ENV,
	VIBE_SESSION_LOGGING_SAVE_DIR_ENV,
	vibeSessionExists,
} from "./vibe-session-options";

const VIBE_UNSCOPED_WORKSPACE_ID = "__home__";
const VIBE_SESSION_SELECTION_FLAGS = ["--session-id", "--resume", "--continue", "-c"] as const;
const VIBE_APPROVAL_SELECTION_FLAGS = ["--approval-policy", "--smart-approve", "--auto-approve", "--yolo"] as const;

export function assertVibeLaunchIsSupported(input: AgentAdapterLaunchInput): void {
	const unsupported = getUnsupportedAgentLaunchOperations("vibe", {
		startInPlanMode: input.startInPlanMode,
		imagesRequested: (input.images?.length ?? 0) > 0,
		// The API deliberately does not request this as an unsupported operation:
		// Vibe has a real approval-policy flag, and the adapter maps it below.
		autonomousModeRequested: false,
	});
	const message = formatUnsupportedAgentLaunchError("vibe", unsupported);
	if (message) {
		throw new Error(message);
	}
}

function assertKanbanOwnsSessionSelection(args: readonly string[]): void {
	const conflicting = VIBE_SESSION_SELECTION_FLAGS.find((flag) => hasCliOption(args, flag));
	if (conflicting) {
		throw new Error(
			`Kanban owns Mistral Vibe session selection for a task. Remove ${conflicting} from the launch arguments; Kanban supplies the exact session id instead of a latest-session resume.`,
		);
	}
}

export async function prepareVibeLaunch(input: AgentAdapterLaunchInput): Promise<PreparedAgentLaunch> {
	assertVibeLaunchIsSupported(input);
	assertKanbanOwnsSessionSelection(input.args);
	const version = await probeVibeVersion(input.binary?.trim() || "vibe", {
		cwd: input.cwd,
		env: input.env,
	});
	const compatibility = describeVibeCompatibility(version);
	if (compatibility.remediation) {
		throw new Error(compatibility.remediation);
	}

	const scope = {
		workspaceId: input.workspaceId?.trim() || VIBE_UNSCOPED_WORKSPACE_ID,
		taskId: input.taskId,
	};
	const sessionDir = getVibeTaskSessionDir(scope);
	let sessionId: string;
	if (input.resumeFromTrash) {
		const recorded = normalizeVibeSessionId(input.externalSessionId ?? "");
		if (!isValidVibeSessionId(recorded)) {
			throw new Error(
				"Mistral Vibe cannot resume this card: Kanban has no exact Vibe session UUID stored for it. Start a new Vibe session instead of continuing the most recent conversation.",
			);
		}
		if (!(await vibeSessionExists(sessionDir, recorded))) {
			throw new Error(
				`Mistral Vibe session ${recorded} is not available in this workspace, so Kanban will not continue an unrelated session in its place. Start a new Vibe session for this card.`,
			);
		}
		sessionId = recorded;
	} else {
		await ensureVibeSessionDir(sessionDir);
		sessionId = createVibeSessionId();
		// A random UUID collision is vanishingly unlikely, but never turn it into
		// a launch that Vibe rejects or a resume of somebody else's session.
		if (await vibeSessionExists(sessionDir, sessionId)) {
			throw new Error("Could not allocate a fresh Mistral Vibe session UUID; try the launch again.");
		}
	}

	const args = [...input.args];
	if (input.resumeFromTrash) {
		args.push("--resume", sessionId);
	} else {
		args.push("--session-id", sessionId);
	}
	if (input.autonomousModeEnabled && !VIBE_APPROVAL_SELECTION_FLAGS.some((flag) => hasCliOption(args, flag))) {
		// This names the policy directly instead of relying on a legacy alias.
		// Vibe still applies its own admin/agent permission restrictions.
		args.push("--approval-policy", "auto-approve");
	}

	// `--` keeps a prompt beginning with a dash positional rather than letting
	// clap interpret it as another option. Keep the TUI so follow-up input works.
	const withPromptLaunch = input.prompt.trim()
		? withPrompt([...args, "--"], input.prompt, "append")
		: { args, env: {} };

	return {
		...withPromptLaunch,
		env: {
			...withPromptLaunch.env,
			// Environment-layer values are additive: they select durable session
			// storage without replacing VIBE_HOME, providers, auth or hooks.toml.
			[VIBE_SESSION_LOGGING_ENABLED_ENV]: "true",
			[VIBE_SESSION_LOGGING_SAVE_DIR_ENV]: sessionDir,
			[VIBE_SESSION_LOGGING_PREFIX_ENV]: "session",
			// VIBE_CWD is a CLI fallback; pin it to the task worktree so an
			// inherited shell value cannot redirect the agent elsewhere.
			[VIBE_CWD_ENV]: input.cwd,
		},
		externalSessionId: sessionId,
	};
}

export const vibeAdapter: AgentSessionAdapter = {
	async prepare(input) {
		return await prepareVibeLaunch(input);
	},
};
