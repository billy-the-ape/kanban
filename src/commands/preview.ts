// ER-07: the agent-facing CLI for bounded Playwright checks.
//
// `kanban preview check` is the task-scoped action an agent runs against its
// own already-running preview. Identity comes from the hook runtime context
// Kanban injects into every task agent session (KANBAN_HOOK_TASK_ID /
// KANBAN_HOOK_WORKSPACE_ID / KANBAN_HOOK_ATTEMPT_ID), so the request is bound
// to the active task/writer — the runtime rejects it otherwise.
//
// The printed summary is deliberately short: status, totals, the first failed
// steps, and the artifact names. The full record (and the screenshots it
// references) lives in the task-scoped preview-checks storage; this command
// never dumps worker logs into model context.

import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import type { Command } from "commander";

import {
	type RuntimePreviewCheckInteraction,
	type RuntimePreviewCheckResponse,
	runtimePreviewCheckInteractionSchema,
} from "../core/api-contract";
import { buildKanbanRuntimeUrl, getRuntimeFetch } from "../core/runtime-endpoint";
import {
	PREVIEW_CHECK_MAX_INTERACTIONS,
	resolvePreviewCheckPolicy,
	validatePreviewCheckInteractions,
} from "../preview/preview-check-policy";
import { type HookRuntimeContext, parseHookRuntimeContextFromEnv } from "../terminal/hook-runtime-context";
import type { RuntimeAppRouter } from "../trpc/app-router";

interface PreviewCheckCommandOptions {
	suite?: string;
	interactions?: string;
	/** ER-08: agent-declared hint about where this turn's change is visible. */
	followRoute?: string;
	followComponent?: string;
}

function printJson(payload: unknown): void {
	process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * Parses the `--interactions` JSON through the real contract schema, so the CLI
 * refuses anything the runtime would refuse before spending a request on it.
 */
export function parsePreviewCheckInteractionsOption(raw: string | undefined): {
	interactions?: RuntimePreviewCheckInteraction[];
	error?: string;
} {
	if (raw === undefined) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { error: "--interactions must be a JSON array of interactions." };
	}
	if (!Array.isArray(parsed)) {
		return { error: "--interactions must be a JSON array of interactions." };
	}
	const interactions: RuntimePreviewCheckInteraction[] = [];
	for (const entry of parsed) {
		const result = runtimePreviewCheckInteractionSchema.safeParse(entry);
		if (!result.success) {
			return {
				error: `--interactions carries an invalid interaction: each entry needs action goto/expectText/clickText with bounded route/text.`,
			};
		}
		interactions.push(result.data);
	}
	const validated = validatePreviewCheckInteractions(interactions);
	if (!validated.ok) {
		return { error: validated.message };
	}
	return { interactions: validated.interactions };
}

/** The compact, model-context-friendly summary of a check response. */
export function summarizePreviewCheckResponse(response: RuntimePreviewCheckResponse): Record<string, unknown> {
	const result = response.result;
	if (result === null) {
		return {
			ok: response.ok,
			status: response.ok ? "completed" : "refused",
			message: response.message,
		};
	}
	return {
		ok: response.ok,
		status: result.status,
		checkId: result.checkId,
		suite: result.suite,
		interactionCount: result.interactionCount,
		durationMs: result.durationMs,
		totals: result.totals,
		failedSteps: result.failedSteps.slice(0, 3),
		artifacts: result.artifacts.map((artifact) => artifact.name),
		verifiedRoute: result.verifiedRoute,
		testTarget: result.testTarget,
		followHint: result.followHint ?? null,
		message: result.message,
	};
}

async function runPreviewCheckCommand(options: PreviewCheckCommandOptions): Promise<void> {
	let context: HookRuntimeContext;
	try {
		context = parseHookRuntimeContextFromEnv();
	} catch (error) {
		printJson({
			ok: false,
			status: "refused",
			message: `kanban preview check must run inside a Kanban task agent session: ${
				error instanceof Error ? error.message : String(error)
			}`,
		});
		process.exitCode = 2;
		return;
	}

	if ((options.suite !== undefined ? 1 : 0) + (options.interactions !== undefined ? 1 : 0) !== 1) {
		printJson({
			ok: false,
			status: "refused",
			message: "Provide exactly one of --suite <name> or --interactions <json>.",
		});
		process.exitCode = 2;
		return;
	}

	let interactions: RuntimePreviewCheckInteraction[] | undefined;
	if (options.interactions !== undefined) {
		const parsed = parsePreviewCheckInteractionsOption(options.interactions);
		if (parsed.error !== undefined) {
			printJson({ ok: false, status: "refused", message: parsed.error });
			process.exitCode = 2;
			return;
		}
		interactions = parsed.interactions;
		if (interactions !== undefined && interactions.length > PREVIEW_CHECK_MAX_INTERACTIONS) {
			printJson({
				ok: false,
				status: "refused",
				message: `At most ${String(PREVIEW_CHECK_MAX_INTERACTIONS)} interactions may be requested.`,
			});
			process.exitCode = 2;
			return;
		}
	}

	const runtimeClient = createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			httpBatchLink({
				url: buildKanbanRuntimeUrl("/api/trpc"),
				headers: { "x-kanban-workspace-id": context.workspaceId },
				maxItems: 1,
				fetch: async (url, fetchOptions) => {
					const runtimeFetch = await getRuntimeFetch();
					// The check is bounded by the runtime policy; the CLI waits past
					// that bound only long enough to collect the settled result.
					const timeoutMs = resolvePreviewCheckPolicy().timeoutMs + 30_000;
					return await runtimeFetch(url, { ...fetchOptions, signal: AbortSignal.timeout(timeoutMs) });
				},
			}),
		],
	});

	try {
		const response = await runtimeClient.preview.requestCheck.mutate({
			taskId: context.taskId,
			...(options.suite !== undefined ? { suite: options.suite } : {}),
			...(interactions !== undefined ? { interactions } : {}),
			...(options.followRoute !== undefined
				? {
						followHint: {
							route: options.followRoute,
							...(options.followComponent !== undefined ? { component: options.followComponent } : {}),
						},
					}
				: {}),
			...(context.attemptId !== undefined ? { attemptId: context.attemptId } : {}),
		});
		printJson(summarizePreviewCheckResponse(response));
		process.exitCode = response.ok && response.result?.status === "passed" ? 0 : 1;
	} catch (error) {
		printJson({
			ok: false,
			status: "error",
			message: `preview check failed at runtime: ${error instanceof Error ? error.message : String(error)}`,
		});
		process.exitCode = 1;
	}
}

export function registerPreviewCommand(program: Command): void {
	const preview = program
		.command("preview")
		.description("Agent-facing actions for the task's running preview (ER-07).");

	preview
		.command("check")
		.description(
			"Run a bounded Playwright check against this task's already-running preview and print a short evidence summary.",
		)
		.option("--suite <name>", "Approved check suite id (e.g. kanban-board).")
		.option(
			"--interactions <json>",
			'Bounded JSON interaction list, e.g. [{"action":"goto","route":"/demo-project"}]. Mutually exclusive with --suite.',
		)
		.option(
			"--follow-route <route>",
			"ER-08: declare where this turn's change is visible (a declared mapping route or id), so a running preview can follow it.",
		)
		.option("--follow-component <anchor>", "ER-08: optional stable component anchor within the follow route.")
		.action(async (options: PreviewCheckCommandOptions) => {
			await runPreviewCheckCommand(options);
		});
}
