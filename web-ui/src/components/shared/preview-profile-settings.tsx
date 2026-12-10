// ER-03: the project's preview profile defaults, in the existing project settings
// surface.
//
// Only project-level defaults live here: the per-task overrides (and the running
// generation) belong to the Preview pane, where the worktree and generation state
// are visible. Two things this file deliberately does not offer.
//
// * **No gateway fields.** The DNS suffix, listener host/port, board origin, and
//   TLS material stay environment variables (`KANBAN_PREVIEW_GATEWAY_*`) because
//   they are provisioning, not preference: a wildcard certificate cannot be
//   requested from a browser, and a form that looked like it could would invite an
//   operator to "fix" the preview by editing something that has to be deployed.
// * **No secrets.** An environment entry is either a plain value or a *reference*;
//   the resolved secret never passes through this page in either direction. That
//   is the runtime's rule (`preview-settings.ts` resolves references at launch),
//   and the form mirrors it instead of pretending it could store one.

import { RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
	PREVIEW_INPUT_CLASS_NAME,
	PreviewEnvEntryEditor,
	PreviewFieldRow,
	PreviewIssues,
	PreviewNotice,
	parsePreviewArgs,
	parsePreviewList,
} from "@/components/shared/preview-environment-primitives";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { usePreviewListField } from "@/hooks/use-preview-list-field";
import { previewIssueLines, previewProfileFieldNote } from "@/preview/preview-view-model";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimePreviewProfile,
	RuntimePreviewProfileGetResponse,
	RuntimePreviewProfileSave,
	RuntimePreviewProfileSaveResponse,
} from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

const GATEWAY_NOTE =
	"Private preview gateway settings (the DNS suffix, listener host and port, board origin, and TLS certificate) stay deployment-side environment variables, so they are not editable here. This page only decides which environments Kanban may launch and how they are reached once the gateway exists.";

function draftFromProfile(
	profile: RuntimePreviewProfile | null,
	defaults: RuntimePreviewProfile,
): RuntimePreviewProfileSave {
	const source = profile ?? defaults;
	return {
		enabled: source.enabled,
		directory: source.directory,
		command: source.command,
		args: [...source.args],
		applicationPort: source.applicationPort,
		entryPath: source.entryPath,
		readinessPath: source.readinessPath,
		readinessTimeoutMs: source.readinessTimeoutMs,
		image: source.image,
		writablePaths: [...source.writablePaths],
		env: source.env.map((entry) => ({ ...entry })),
		limits: { ...source.limits },
		shareSafeForWan: source.shareSafeForWan === true,
	};
}

/**
 * Why the save was refused, in the runtime's own words. A refused save arrives with `issues`
 * and frequently **no** `error` (that is how validation failures are reported), so a notice
 * that reads only `error` says something was refused without ever naming what to fix.
 */
function previewRefusalDetail(result: RuntimePreviewProfileSaveResponse): string {
	const parts = [result.error ?? "", ...previewIssueLines(result.issues)].filter((line) => line.trim().length > 0);
	return parts.length > 0 ? parts.join(" — ") : "The profile was refused; nothing was stored.";
}

export function PreviewProfileSettings({
	workspaceId,
	open,
}: {
	workspaceId: string | null;
	/** Only read while the settings dialog is open, like every other section. */
	open: boolean;
}): React.ReactElement {
	const queryFn = useCallback(
		async () => await getRuntimeTrpcClient(workspaceId).preview.getProjectProfile.query(),
		[workspaceId],
	);
	const profileQuery = useTrpcQuery<RuntimePreviewProfileGetResponse>({
		enabled: open && workspaceId !== null,
		queryFn,
	});
	const stored = profileQuery.data?.profile ?? null;
	const defaults = profileQuery.data?.defaults ?? null;
	const [draft, setDraft] = useState<RuntimePreviewProfileSave | null>(null);
	const [saveResult, setSaveResult] = useState<RuntimePreviewProfileSaveResponse | null>(null);
	const [isSaving, setIsSaving] = useState(false);
	const seededRef = useRef<string | null>(null);

	// Seed once per (workspace, stored bytes): a save response and a re-read of the
	// same profile must not wipe what the operator is editing, and a project switch
	// must not keep the previous project's draft.
	useEffect(() => {
		if (!profileQuery.data) {
			return;
		}
		const key = `${workspaceId ?? "global"}:${JSON.stringify(profileQuery.data.profile ?? null)}`;
		if (seededRef.current === key) {
			return;
		}
		seededRef.current = key;
		setDraft(draftFromProfile(profileQuery.data.profile, profileQuery.data.defaults));
		setSaveResult(null);
	}, [profileQuery.data, workspaceId]);

	const setField = useCallback(
		<K extends keyof RuntimePreviewProfileSave>(key: K, value: RuntimePreviewProfileSave[K]) => {
			setDraft((current) => ({ ...(current ?? {}), [key]: value }));
		},
		[],
	);

	const runnerIssues = useMemo(
		() => (profileQuery.data?.issues ?? []).filter((issue) => issue.field === "runner"),
		[profileQuery.data?.issues],
	);
	const profileIssues = useMemo(
		() => (profileQuery.data?.issues ?? []).filter((issue) => issue.field !== "runner"),
		[profileQuery.data?.issues],
	);

	const saveProfile = useCallback(
		async (profile: RuntimePreviewProfileSave | null) => {
			setIsSaving(true);
			setSaveResult(null);
			try {
				const response = await getRuntimeTrpcClient(workspaceId).preview.saveProjectProfile.mutate({ profile });
				setSaveResult(response);
				await profileQuery.refetch();
			} catch (error) {
				setSaveResult({
					ok: false,
					profile: stored,
					issues: [],
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				setIsSaving(false);
			}
		},
		[profileQuery, stored, workspaceId],
	);

	// Review: the same argument the task editor had — re-parsing on every keystroke ate the
	// separator between parts, so `run dev` could only ever arrive by paste. The text is local
	// and the list is parsed on blur and when the profile is saved.
	const argsField = usePreviewListField({
		value: draft?.args ?? [],
		format: (parts) => parts.join(" "),
		parse: parsePreviewArgs,
		commit: (parts) => setField("args", parts),
		isCommitted: true,
	});
	const writablePathsField = usePreviewListField({
		value: draft?.writablePaths ?? [],
		format: (parts) => parts.join(", "),
		parse: parsePreviewList,
		commit: (parts) => setField("writablePaths", parts),
		isCommitted: true,
	});

	/** What the operator sees is what gets stored, including text that never left its field. */
	function draftWithPendingText(): RuntimePreviewProfileSave | null {
		if (draft === null) {
			return null;
		}
		const args = argsField.pendingParts();
		const paths = writablePathsField.pendingParts();
		if (args === null && paths === null) {
			return draft;
		}
		return {
			...draft,
			...(args === null ? {} : { args }),
			...(paths === null ? {} : { writablePaths: paths }),
		};
	}

	if (workspaceId === null) {
		return (
			<div className="flex min-w-0 flex-col gap-2" data-testid="preview-profile-settings">
				<PreviewNotice text="Open a workspace to configure preview environments for its projects." />
			</div>
		);
	}

	if (profileQuery.isLoading && !profileQuery.data) {
		return (
			<div className="flex min-w-0 flex-col gap-2" data-testid="preview-profile-settings">
				<p className="m-0 flex items-center gap-1.5 text-[11px] text-text-secondary" role="status">
					<Spinner size={11} />
					Reading this project's preview profile…
				</p>
			</div>
		);
	}

	if (profileQuery.isError && !profileQuery.data) {
		return (
			<div className="flex min-w-0 flex-col gap-2" data-testid="preview-profile-settings">
				<PreviewNotice
					tone="danger"
					text={`The preview profile could not be read: ${profileQuery.error?.message ?? "unknown error"}`}
				/>
				<Button size="sm" onClick={() => void profileQuery.refetch()}>
					Retry
				</Button>
			</div>
		);
	}

	const limitDraft = draft?.limits ?? {};

	return (
		<div className="flex min-w-0 flex-col gap-2" data-testid="preview-profile-settings">
			{runnerIssues.map((issue) => (
				<PreviewNotice key={issue.message} tone="warning" text={`${issue.field}: ${issue.message}`} />
			))}
			{profileIssues.length > 0 ? <PreviewIssues issues={profileIssues} /> : null}
			<PreviewNotice text={previewProfileFieldNote(stored)} />

			<PreviewFieldRow label="Enabled" overridden={draft?.enabled === true} inherited="Off until you turn it on">
				<label className="flex items-center gap-2 text-xs text-text-secondary">
					<input
						type="checkbox"
						checked={draft?.enabled ?? false}
						onChange={(event) => setField("enabled", event.target.checked)}
						className="accent-accent"
						aria-label="Enable preview environments for this project"
					/>
					{draft?.enabled ? "Tasks may start a preview environment" : "No task may start a preview environment"}
				</label>
			</PreviewFieldRow>

			{/* ER-06: WAN sharing is the one share decision that lives in the profile,
			    because it is a judgment about *this dev server's* exposed surface: dev
			    servers can leak source, maps, file-related endpoints, and diagnostics.
			    Project-level only — a task override can never widen it. */}
			<PreviewFieldRow
				label="WAN share approval"
				overridden={draft?.shareSafeForWan === true}
				inherited="private (no internet-facing sharing)"
				hint="Approve this profile's dev surface for an internet-facing (WAN) preview audience. Leave off unless the framework's dev surface is restricted; private audiences (LAN/tailnet) do not need it."
			>
				<label className="flex items-center gap-2 text-xs text-text-secondary">
					<input
						type="checkbox"
						checked={draft?.shareSafeForWan === true}
						onChange={(event) => setField("shareSafeForWan", event.target.checked)}
						className="accent-accent"
						aria-label="Approve this profile for WAN preview sharing"
					/>
					{draft?.shareSafeForWan === true
						? "Approved: WAN audiences may be offered for this profile"
						: "Not approved: WAN sharing stays refused for this profile"}
				</label>
			</PreviewFieldRow>

			<PreviewFieldRow
				label="Runner image"
				overridden={(draft?.image ?? "").trim().length > 0}
				inherited="the host default image"
				hint="The toolchain the dev server runs in. Only the project may name it: a task override cannot change it."
			>
				<input
					value={draft?.image ?? ""}
					onChange={(event) => setField("image", event.target.value)}
					placeholder="node:22-slim"
					aria-label="Runner image"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Working directory" overridden inherited="the worktree root">
				<input
					value={draft?.directory ?? ""}
					onChange={(event) => setField("directory", event.target.value)}
					placeholder="."
					aria-label="Working directory"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Start command" overridden inherited="no command (nothing to launch)">
				<input
					value={draft?.command ?? ""}
					onChange={(event) => setField("command", event.target.value)}
					placeholder="npm"
					aria-label="Start command"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Arguments" overridden inherited="none">
				<input
					value={argsField.value}
					onChange={(event) => argsField.onValueChange(event.target.value)}
					onBlur={argsField.onBlur}
					placeholder="run dev"
					aria-label="Start arguments"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow
				label="Application port"
				overridden={draft?.applicationPort !== undefined && draft?.applicationPort !== null}
				inherited="the profile default"
				hint="Inside the runner's private network only. Nothing here opens a host, gateway, or Kanban port."
			>
				<input
					type="number"
					min={1024}
					max={65535}
					value={
						draft?.applicationPort === undefined || draft?.applicationPort === null
							? ""
							: String(draft.applicationPort)
					}
					onChange={(event) => {
						const raw = event.currentTarget.value.trim();
						setField("applicationPort", raw.length === 0 ? null : Number.parseInt(raw, 10));
					}}
					placeholder={String(defaults?.applicationPort ?? 5173)}
					aria-label="Application port"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Entry path" overridden inherited="/">
				<input
					value={draft?.entryPath ?? ""}
					onChange={(event) => setField("entryPath", event.target.value)}
					placeholder="/"
					aria-label="Entry path"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Readiness path" overridden inherited="/">
				<input
					value={draft?.readinessPath ?? ""}
					onChange={(event) => setField("readinessPath", event.target.value)}
					placeholder="/"
					aria-label="Readiness path"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow label="Readiness timeout (ms)" overridden inherited="30000">
				<input
					type="number"
					min={1000}
					value={
						draft?.readinessTimeoutMs === undefined || draft?.readinessTimeoutMs === null
							? ""
							: String(draft.readinessTimeoutMs)
					}
					onChange={(event) => {
						const raw = event.currentTarget.value.trim();
						// `null` is the contract's **clear** signal, like Application port. `undefined`
						// means "untouched", and `mergePreviewProfileSave` keeps the stored number for
						// anything untouched — so emptying this field used to answer `ok: true` and put the
						// old timeout straight back into the input on the next read.
						setField("readinessTimeoutMs", raw.length === 0 ? null : Number.parseInt(raw, 10));
					}}
					placeholder={String(defaults?.readinessTimeoutMs ?? 30000)}
					aria-label="Readiness timeout in milliseconds"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow
				label="Writable paths"
				overridden={(draft?.writablePaths?.length ?? 0) > 0}
				inherited="none (the worktree is mounted read-only)"
				hint="Comma-separated, worktree-relative. The worktree root and any .git path are refused: a container that can write linked-worktree metadata can repoint the host's next Git command."
			>
				<input
					value={writablePathsField.value}
					onChange={(event) => writablePathsField.onValueChange(event.target.value)}
					onBlur={writablePathsField.onBlur}
					placeholder="node_modules/.vite"
					aria-label="Writable paths"
					className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
				/>
			</PreviewFieldRow>

			<PreviewFieldRow
				label="Development environment"
				overridden={(draft?.env?.length ?? 0) > 0}
				inherited="nothing beyond the runner's own values"
				hint="Browser-exposed names (VITE_ and friends) are validated as public values, and reserved names (PATH, HOME, NODE_OPTIONS, GIT_*) are refused. Secret entries are stored as references and resolved only at launch."
			>
				<PreviewEnvEntryEditor entries={draft?.env ?? []} onChange={(next) => setField("env", next)} />
			</PreviewFieldRow>

			<PreviewFieldRow label="Resource limits" overridden inherited="the runner defaults">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<label className="flex items-center gap-1 text-[11px] text-text-secondary">
						CPUs
						<input
							type="number"
							step={0.1}
							min={0.1}
							value={limitDraft.cpus === undefined || limitDraft.cpus === null ? "" : String(limitDraft.cpus)}
							onChange={(event) => {
								const raw = event.currentTarget.value.trim();
								// `null` clears the limit back to its runner default; `undefined` would tell
								// the merge this field was never touched (see readinessTimeoutMs above).
								setField("limits", {
									...limitDraft,
									cpus: raw.length === 0 ? null : Number.parseFloat(raw),
								});
							}}
							placeholder={String(defaults?.limits?.cpus ?? 1)}
							aria-label="CPU limit"
							className={cn(PREVIEW_INPUT_CLASS_NAME, "w-20")}
						/>
					</label>
					<label className="flex items-center gap-1 text-[11px] text-text-secondary">
						Memory (MB)
						<input
							type="number"
							min={128}
							value={
								limitDraft.memoryMb === undefined || limitDraft.memoryMb === null
									? ""
									: String(limitDraft.memoryMb)
							}
							onChange={(event) => {
								const raw = event.currentTarget.value.trim();
								setField("limits", {
									...limitDraft,
									memoryMb: raw.length === 0 ? null : Number.parseInt(raw, 10),
								});
							}}
							placeholder={String(defaults?.limits?.memoryMb ?? 1024)}
							aria-label="Memory limit in megabytes"
							className={cn(PREVIEW_INPUT_CLASS_NAME, "w-24")}
						/>
					</label>
					<label className="flex items-center gap-1 text-[11px] text-text-secondary">
						Processes
						<input
							type="number"
							min={32}
							value={limitDraft.pids === undefined || limitDraft.pids === null ? "" : String(limitDraft.pids)}
							onChange={(event) => {
								const raw = event.currentTarget.value.trim();
								setField("limits", {
									...limitDraft,
									pids: raw.length === 0 ? null : Number.parseInt(raw, 10),
								});
							}}
							placeholder={String(defaults?.limits?.pids ?? 256)}
							aria-label="Process limit"
							className={cn(PREVIEW_INPUT_CLASS_NAME, "w-20")}
						/>
					</label>
				</div>
			</PreviewFieldRow>

			{saveResult && !saveResult.ok ? (
				<PreviewNotice tone="danger" text={previewRefusalDetail(saveResult)} testId="preview-profile-save-error" />
			) : null}
			{saveResult?.ok ? (
				<PreviewNotice text="Saved. Live generations keep running with what they started; they pick the new values up on Restart." />
			) : null}

			<div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
				<Button
					size="sm"
					variant="primary"
					disabled={isSaving || draft === null}
					icon={isSaving ? <Spinner size={12} /> : undefined}
					onClick={() => void saveProfile(draftWithPendingText())}
					data-preview-profile-save
				>
					Save profile
				</Button>
				<Button
					size="sm"
					variant="ghost"
					icon={<RefreshCw size={12} />}
					disabled={isSaving || defaults === null}
					onClick={() => {
						if (defaults !== null) {
							setDraft(draftFromProfile(null, defaults));
						}
					}}
					data-preview-profile-restore-defaults
				>
					Fill defaults
				</Button>
				<Button
					size="sm"
					variant="danger"
					icon={<Trash2 size={12} />}
					disabled={isSaving || stored === null}
					onClick={() => void saveProfile(null)}
					data-preview-profile-remove
				>
					Remove profile
				</Button>
			</div>

			<PreviewNotice text={GATEWAY_NOTE} />
		</div>
	);
}
