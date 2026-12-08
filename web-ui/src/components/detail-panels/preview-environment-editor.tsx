// ER-03: the per-task preview environment editor.
//
// The operator sees what a launch would actually use (the effective profile), and
// each field says whether it came from this task or from the project. A field is
// only *sent* when the operator touched it: the override is a partial record, so
// an untouched field keeps inheriting, and "Use default" removes the key instead
// of writing the inherited value into the task — the difference matters after the
// project defaults change, when an inherited field should follow along.
//
// Two boundaries are visible here on purpose. A task cannot choose the runner
// image or raise resource limits (the override schema has no such fields, and the
// server refuses them), and nothing in this form starts anything: saving an
// override is a save, and applying it to a live generation is an explicit Restart.

import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	PREVIEW_INPUT_CLASS_NAME,
	PreviewEnvEntryEditor,
	PreviewEnvEntryList,
	PreviewFieldRow,
	PreviewIssues,
	PreviewNotice,
	parsePreviewArgs,
	parsePreviewList,
	previewEnvEntriesFromEffective,
} from "@/components/shared/preview-environment-primitives";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { NativeSelect } from "@/components/ui/native-select";
import { usePreviewListField } from "@/hooks/use-preview-list-field";
import { isPreviewOverrideEmpty, previewInheritedValues, summarizePreviewOverride } from "@/preview/preview-view-model";
import type {
	RuntimePreviewEffectiveProfile,
	RuntimePreviewEnvEntry,
	RuntimePreviewIssue,
	RuntimePreviewTaskOverride,
} from "@/runtime/types";

function sameOverride(left: RuntimePreviewTaskOverride | null, right: RuntimePreviewTaskOverride | null): boolean {
	return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

export function PreviewEnvironmentEditor({
	taskId,
	effective,
	effectiveIssues,
	override,
	overrideError,
	secretResolverConfigured,
	staleProfile,
	canEdit,
	pending,
	onSave,
}: {
	/** Only part of the *identity*: leaving a task must never carry its draft over. */
	taskId: string;
	effective: RuntimePreviewEffectiveProfile | null;
	effectiveIssues: RuntimePreviewIssue[];
	override: RuntimePreviewTaskOverride | null;
	/** Set when the stored override could not be read — not the same as having none. */
	overrideError: string | null;
	secretResolverConfigured: boolean;
	staleProfile: boolean;
	canEdit: boolean;
	pending: boolean;
	onSave: (override: RuntimePreviewTaskOverride | null) => Promise<{ ok: boolean; message: string | null }>;
}): React.ReactElement {
	const [draft, setDraft] = useState<RuntimePreviewTaskOverride | null>(override);
	const [envDraft, setEnvDraft] = useState<RuntimePreviewEnvEntry[] | null>(override?.env ?? null);
	const [isEnvOverridden, setIsEnvOverridden] = useState(override?.env !== undefined);
	const [saveMessage, setSaveMessage] = useState<string | null>(null);
	const inherited = useMemo(() => previewInheritedValues(effective), [effective]);
	const seededRef = useRef<{ taskId: string; json: string } | null>(null);

	// The stored override (or another task's) is the truth: a save response, a
	// reset, or a task switch re-seeds the draft. A *deep-equal* refresh does not —
	// the pane keeps asking while a launch is in flight, and re-seeding on every
	// response would silently discard what the operator is halfway through typing.
	useEffect(() => {
		const json = JSON.stringify(override ?? null);
		if (seededRef.current?.taskId === taskId && seededRef.current.json === json) {
			return;
		}
		seededRef.current = { taskId, json };
		setDraft(override);
		setEnvDraft(override?.env ?? null);
		setIsEnvOverridden(override?.env !== undefined);
		setSaveMessage(null);
	}, [taskId, override]);

	const setField = useCallback(
		<K extends keyof RuntimePreviewTaskOverride>(key: K, value: RuntimePreviewTaskOverride[K]) => {
			setDraft((current) => ({ ...(current ?? {}), [key]: value }));
		},
		[],
	);

	const clearField = useCallback((key: keyof RuntimePreviewTaskOverride) => {
		setDraft((current) => {
			if (!current) {
				return null;
			}
			const next: RuntimePreviewTaskOverride = { ...current };
			delete next[key];
			return isPreviewOverrideEmpty(next) ? null : next;
		});
	}, []);

	// One rule for every text override: **empty means inherit**, applied as the operator types
	// rather than on blur. A draft holding `command: ""` (or an empty entry/readiness path) still
	// reads as "Overridden" while the input falls back to the inherited placeholder, and saving it
	// hands the runtime an empty command or path — a launch that either fails or starts the wrong
	// thing. `clearField` keeps the partial-override contract: the key is removed, so a later change
	// to the project default still flows through.
	const setTextField = useCallback(
		<K extends "directory" | "command" | "entryPath" | "readinessPath">(key: K, value: string) => {
			if (value.trim().length === 0) {
				clearField(key);
				return;
			}
			setField(key, value);
		},
		[clearField, setField],
	);

	const isOverridden = useCallback(
		(key: keyof RuntimePreviewTaskOverride) => (key === "env" ? isEnvOverridden : draft?.[key] !== undefined),
		[draft, isEnvOverridden],
	);

	// Review: these two inputs re-parsed on every keystroke, which ate the separator that
	// proves the next word is a new part — `run` + space came back as `run`, so typing
	// `run dev` produced `rundev` and only a paste could set a multi-value override. The text
	// is local now; the list is parsed on blur and on save.
	const argsField = usePreviewListField({
		value: draft?.args ?? null,
		format: (parts) => parts.join(" "),
		parse: parsePreviewArgs,
		commit: (parts) => setField("args", parts),
		isCommitted: draft?.args !== undefined,
	});
	const writablePathsField = usePreviewListField({
		value: draft?.writablePaths ?? null,
		format: (parts) => parts.join(", "),
		parse: parsePreviewList,
		commit: (parts) => setField("writablePaths", parts),
		isCommitted: draft?.writablePaths !== undefined,
	});

	const buildPayload = useCallback((): RuntimePreviewTaskOverride | null => {
		const next: RuntimePreviewTaskOverride = { ...(draft ?? {}) };
		// Text that never left its field still counts: an operator who typed a list and
		// pressed Save meant it.
		const pendingArgs = argsField.pendingParts();
		if (pendingArgs !== null) {
			next.args = pendingArgs;
		}
		const pendingPaths = writablePathsField.pendingParts();
		if (pendingPaths !== null) {
			next.writablePaths = pendingPaths;
		}
		if (isEnvOverridden) {
			next.env = envDraft ?? [];
		} else {
			delete next.env;
		}
		return isPreviewOverrideEmpty(next) ? null : next;
	}, [argsField, draft, envDraft, isEnvOverridden, writablePathsField]);

	const payload = buildPayload();
	const isDirty = !sameOverride(payload, override);
	// An unreadable stored override is not an empty one: editing it would be a write over
	// bytes this page never saw, and a reset would clear an override that still applies to
	// every launch. Reads stay available (the effective profile is a separate read), writes
	// do not.
	const canWrite = canEdit && overrideError === null;
	// Field keys would read as `applicationPort, readinessPath`; the operator knows
	// these inputs by their labels, and the same sentence is the section subtitle.
	const overriddenFields = summarizePreviewOverride(override);

	const handleSave = useCallback(async () => {
		const result = await onSave(payload);
		// Problems with the saved record come back as `effective.issues` on the next
		// read (the same shared validation the launch path runs), so only the
		// transport/refusal sentence is rendered from the result itself.
		setSaveMessage(
			result.ok ? "Saved. A live environment picks the change up on the next Start or Restart." : result.message,
		);
	}, [onSave, payload]);

	const handleReset = useCallback(async () => {
		const result = await onSave(null);
		if (result.ok) {
			setDraft(null);
			setEnvDraft(null);
			setIsEnvOverridden(false);
		}
		setSaveMessage(
			result.ok
				? "Removed this task's overrides, so every field inherits the project profile again."
				: result.message,
		);
	}, [onSave]);

	return (
		<div className="flex min-w-0 flex-col gap-2" data-testid="preview-environment-editor">
			{overrideError ? (
				<PreviewNotice
					tone="danger"
					text={`${overrideError} Nothing is labelled inherited below, and saving or resetting is refused until the read works — a write would overwrite (or clear) an override this page never saw.`}
					testId="preview-override-error"
				/>
			) : overriddenFields !== null ? (
				<p className="m-0 text-[11px] text-text-secondary" data-preview-override-summary>
					This task overrides: {overriddenFields}
				</p>
			) : (
				<p className="m-0 text-[11px] text-text-tertiary">
					This task has no overrides and uses the project profile exactly as configured.
				</p>
			)}
			<PreviewIssues issues={effectiveIssues} />
			{effective === null && effectiveIssues.length === 0 ? (
				<PreviewNotice text="No effective profile is readable yet, so the values below are placeholders rather than what a launch would use." />
			) : null}

			<div className={cn("flex min-w-0 flex-col", !canEdit && "opacity-60")}>
				<PreviewFieldRow label="Enabled" overridden={isOverridden("enabled")} inherited={inherited.enabled}>
					<NativeSelect
						size="sm"
						value={draft?.enabled === undefined ? "" : draft.enabled ? "on" : "off"}
						aria-label="Whether this task may start a preview environment"
						disabled={!canWrite || pending}
						onChange={(event) => {
							const value = event.currentTarget.value;
							if (value === "") {
								clearField("enabled");
								return;
							}
							setField("enabled", value === "on");
						}}
					>
						<option value="">Inherited ({inherited.enabled})</option>
						<option value="on">On</option>
						<option value="off">Off</option>
					</NativeSelect>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Working directory"
					overridden={isOverridden("directory")}
					inherited={inherited.directory}
					hint="Relative to the task worktree; the runtime never follows it outside."
					onUseDefault={isOverridden("directory") ? () => clearField("directory") : undefined}
				>
					<input
						value={draft?.directory ?? ""}
						onChange={(event) => setTextField("directory", event.target.value)}
						placeholder={inherited.directory}
						aria-label="Working directory override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Start command"
					overridden={isOverridden("command")}
					inherited={inherited.command}
					hint="Run directly, never through a shell, so nothing here is interpolated."
					onUseDefault={isOverridden("command") ? () => clearField("command") : undefined}
				>
					<input
						value={draft?.command ?? ""}
						onChange={(event) => setTextField("command", event.target.value)}
						placeholder={inherited.command}
						aria-label="Start command override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Arguments"
					overridden={isOverridden("args")}
					inherited={inherited.args}
					hint="Space-separated. An empty list is an explicit choice, not an inherited value."
					onUseDefault={isOverridden("args") ? () => clearField("args") : undefined}
				>
					<input
						value={argsField.value}
						onChange={(event) => argsField.onValueChange(event.target.value)}
						onBlur={argsField.onBlur}
						placeholder={inherited.args}
						aria-label="Start arguments override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Application port"
					overridden={isOverridden("applicationPort")}
					inherited={inherited.applicationPort}
					hint="The port inside the runner's private network. It is never a host, gateway, or Kanban port."
					onUseDefault={isOverridden("applicationPort") ? () => clearField("applicationPort") : undefined}
				>
					<input
						type="number"
						min={1024}
						max={65535}
						value={draft?.applicationPort === undefined ? "" : String(draft.applicationPort)}
						onChange={(event) => {
							const raw = event.currentTarget.value.trim();
							if (raw.length === 0) {
								clearField("applicationPort");
								return;
							}
							const parsed = Number.parseInt(raw, 10);
							if (Number.isFinite(parsed)) {
								setField("applicationPort", parsed);
							}
						}}
						placeholder={inherited.applicationPort}
						aria-label="Application port override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Entry path"
					overridden={isOverridden("entryPath")}
					inherited={inherited.entryPath}
					hint="Where the preview frame and the Open in new tab control land."
					onUseDefault={isOverridden("entryPath") ? () => clearField("entryPath") : undefined}
				>
					<input
						value={draft?.entryPath ?? ""}
						onChange={(event) => setTextField("entryPath", event.target.value)}
						placeholder={inherited.entryPath}
						aria-label="Entry path override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Readiness path"
					overridden={isOverridden("readinessPath")}
					inherited={inherited.readinessPath}
					onUseDefault={isOverridden("readinessPath") ? () => clearField("readinessPath") : undefined}
				>
					<input
						value={draft?.readinessPath ?? ""}
						onChange={(event) => setTextField("readinessPath", event.target.value)}
						placeholder={inherited.readinessPath}
						aria-label="Readiness path override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Readiness timeout (ms)"
					overridden={isOverridden("readinessTimeoutMs")}
					inherited={inherited.readinessTimeoutMs}
					onUseDefault={isOverridden("readinessTimeoutMs") ? () => clearField("readinessTimeoutMs") : undefined}
				>
					<input
						type="number"
						min={1000}
						value={draft?.readinessTimeoutMs === undefined ? "" : String(draft.readinessTimeoutMs)}
						onChange={(event) => {
							const raw = event.currentTarget.value.trim();
							if (raw.length === 0) {
								clearField("readinessTimeoutMs");
								return;
							}
							const parsed = Number.parseInt(raw, 10);
							if (Number.isFinite(parsed)) {
								setField("readinessTimeoutMs", parsed);
							}
						}}
						placeholder={inherited.readinessTimeoutMs}
						aria-label="Readiness timeout override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Writable paths"
					overridden={isOverridden("writablePaths")}
					inherited={inherited.writablePaths}
					hint="Comma-separated, worktree-relative. The worktree root and .git are refused by the runtime."
					onUseDefault={isOverridden("writablePaths") ? () => clearField("writablePaths") : undefined}
				>
					<input
						value={writablePathsField.value}
						onChange={(event) => writablePathsField.onValueChange(event.target.value)}
						onBlur={writablePathsField.onBlur}
						placeholder={inherited.writablePaths}
						aria-label="Writable paths override"
						disabled={!canWrite || pending}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
					/>
				</PreviewFieldRow>

				<PreviewFieldRow
					label="Development environment"
					overridden={isEnvOverridden}
					inherited={`${effective?.env.length ?? 0} entries`}
					hint={
						secretResolverConfigured
							? "Secret entries are stored as references and resolved only at launch; a resolved value never reaches this page."
							: "No secret resolver is configured on this host, so a secret reference here cannot resolve."
					}
					onUseDefault={
						isEnvOverridden
							? () => {
									setIsEnvOverridden(false);
									setEnvDraft(null);
									clearField("env");
								}
							: undefined
					}
				>
					{isEnvOverridden ? (
						<PreviewEnvEntryEditor
							entries={envDraft ?? []}
							onChange={(next) => {
								setEnvDraft(next);
								setField("env", next);
							}}
						/>
					) : (
						<div className="flex min-w-0 flex-col gap-1">
							<PreviewEnvEntryList entries={effective?.env ?? []} />
							<Button
								variant="ghost"
								size="sm"
								className="self-start"
								disabled={!canWrite || pending}
								onClick={() => {
									setIsEnvOverridden(true);
									setEnvDraft(previewEnvEntriesFromEffective(effective?.env ?? []));
								}}
								data-preview-env-override-button
							>
								Override environment
							</Button>
						</div>
					)}
				</PreviewFieldRow>
			</div>

			{saveMessage ? (
				<p className="m-0 text-[11px] text-text-secondary" data-preview-save-message>
					{saveMessage}
				</p>
			) : null}
			{staleProfile ? (
				<PreviewNotice
					tone="warning"
					text="The saved profile no longer matches the running generation. Use Restart environment to apply it."
				/>
			) : null}

			<div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
				<Button
					size="sm"
					variant="primary"
					disabled={!canWrite || pending || !isDirty}
					onClick={() => void handleSave()}
					data-preview-save-override
				>
					Save overrides
				</Button>
				<Button
					size="sm"
					variant="ghost"
					icon={<RotateCcw size={12} />}
					disabled={!canWrite || pending || (override === null && !isDirty)}
					onClick={() => void handleReset()}
					data-preview-reset-override
				>
					Reset to defaults
				</Button>
				{!canEdit ? (
					<span className="text-[11px] text-text-tertiary">Open the task in a workspace to edit them.</span>
				) : overrideError ? (
					<span className="text-[11px] text-text-tertiary">
						The stored override has to be readable before it can be edited.
					</span>
				) : null}
			</div>
		</div>
	);
}
