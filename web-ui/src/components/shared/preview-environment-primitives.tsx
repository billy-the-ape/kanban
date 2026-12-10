// ER-03: shared building blocks for editing a preview environment.
//
// The Preview pane (per-task overrides) and the project settings surface (profile
// defaults) describe the *same* record to the operator, so they share the field
// row, the issues list, and especially the environment-entry display: an override
// must never render a secret value differently from the defaults, because the
// runtime only ever reports a `secret_ref` entry as a reference. Keeping the
// masked rendering in one component is what makes "show masked development secret
// references only" a property of the code rather than of two careful reviews.

import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, Plus, RotateCcw, X } from "lucide-react";
import type { ReactNode } from "react";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { NativeSelect } from "@/components/ui/native-select";
import { describePreviewEnvEntry, type PreviewEffectiveEnvEntry } from "@/preview/preview-view-model";
import type { RuntimePreviewEnvEntry, RuntimePreviewIssue } from "@/runtime/types";

export const PREVIEW_INPUT_CLASS_NAME =
	"h-7 w-full min-w-0 rounded-md border border-border-bright bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none";

export function PreviewFieldRow({
	label,
	overridden,
	inherited,
	hint,
	onUseDefault,
	children,
}: {
	label: string;
	/** True when the task sets this field, false when it inherits it. */
	overridden: boolean;
	/** What the field inherits, shown as the input's placeholder. */
	inherited?: string;
	hint?: ReactNode;
	onUseDefault?: () => void;
	children: ReactNode;
}): React.ReactElement {
	return (
		<div className="flex min-w-0 flex-col gap-1 py-1.5" data-preview-field={label}>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<span className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">{label}</span>
				{overridden ? (
					<span className="rounded-sm bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-primary" data-preview-badge>
						Overridden
					</span>
				) : (
					<span
						className="rounded-sm border border-border px-1.5 py-0.5 text-[10px] text-text-tertiary"
						data-preview-badge
					>
						Inherited
					</span>
				)}
				{onUseDefault && overridden ? (
					<Button
						variant="ghost"
						size="sm"
						icon={<RotateCcw size={12} />}
						className="ml-auto h-5 text-[11px]"
						onClick={onUseDefault}
						aria-label={`Use the inherited value for ${label}`}
					>
						Use default
					</Button>
				) : null}
			</div>
			{children}
			{hint ? <p className="m-0 text-[11px] leading-relaxed text-text-tertiary">{hint}</p> : null}
			{!overridden && inherited && inherited.length > 0 ? (
				<p className="m-0 text-[11px] text-text-tertiary" data-preview-inherited>
					Takes effect: {inherited}
				</p>
			) : null}
		</div>
	);
}

export function PreviewIssues({
	issues,
	className,
}: {
	issues: RuntimePreviewIssue[];
	className?: string;
}): React.ReactElement | null {
	if (issues.length === 0) {
		return null;
	}
	return (
		<ul className={cn("m-0 flex list-none flex-col gap-1 p-0", className)} data-preview-issues>
			{issues.map((issue) => (
				<li
					key={`${issue.field}:${issue.message}`}
					className="flex gap-1.5 text-[11px] leading-relaxed text-status-red"
				>
					<span className="font-medium">{issue.field}</span>
					<span className="text-text-secondary">{issue.message}</span>
				</li>
			))}
		</ul>
	);
}

export function PreviewNotice({
	text,
	tone = "neutral",
	className,
	testId,
}: {
	text: string;
	tone?: "neutral" | "warning" | "danger";
	className?: string;
	testId?: string;
}): React.ReactElement {
	return (
		<p
			className={cn(
				"m-0 rounded-md border px-2 py-1.5 text-[11px] leading-relaxed",
				tone === "danger"
					? "border-status-red/30 bg-status-red/5 text-text-primary"
					: tone === "warning"
						? "border-status-gold/30 bg-status-gold/5 text-text-secondary"
						: "border-border bg-surface-1 text-text-secondary",
				className,
			)}
			data-preview-notice={tone}
			data-testid={testId}
		>
			{text}
		</p>
	);
}

/**
 * The effective environment, masked. A plain value is the operator's own
 * non-secret value (browser-exposed variables are validated as public); a secret
 * is only ever a reference plus whether a resolver could reach it.
 */
export function PreviewEnvEntryList({ entries }: { entries: PreviewEffectiveEnvEntry[] }): React.ReactElement {
	if (entries.length === 0) {
		return <p className="m-0 text-[11px] text-text-tertiary">No development environment entries.</p>;
	}
	return (
		<ul className="m-0 flex list-none flex-col gap-1 p-0" data-preview-env-list>
			{entries.map((entry) => {
				const described = describePreviewEnvEntry(entry);
				return (
					<li key={`${entry.kind}:${entry.name}`} className="flex min-w-0 flex-wrap items-baseline gap-1.5">
						<span className="font-mono text-[11px] text-text-primary">{entry.name}</span>
						<span
							className={cn(
								"min-w-0 break-all font-mono text-[11px]",
								described.secret ? "text-text-tertiary italic" : "text-text-secondary",
							)}
						>
							{described.secret ? described.text : described.text.length > 0 ? described.text : "(empty)"}
						</span>
						{described.unresolved ? (
							<span className="rounded-sm border border-status-gold/40 px-1.5 py-0.5 text-[10px] text-status-gold">
								no resolver configured
							</span>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}

/**
 * Seeds an override editor from what a launch would use today. A secret entry
 * carries its *reference* (the value never reaches the browser), so overriding an
 * environment that contains a secret cannot turn a reference into a plain value
 * by accident.
 */
export function previewEnvEntriesFromEffective(entries: PreviewEffectiveEnvEntry[]): RuntimePreviewEnvEntry[] {
	return entries.map((entry) =>
		entry.kind === "secret_ref"
			? { kind: "secret_ref" as const, name: entry.name, secretRef: entry.secretRef ?? "" }
			: { kind: "plain" as const, name: entry.name, value: entry.value ?? "" },
	);
}

export function PreviewEnvEntryEditor({
	entries,
	onChange,
}: {
	entries: RuntimePreviewEnvEntry[];
	onChange: (next: RuntimePreviewEnvEntry[]) => void;
}): React.ReactElement {
	return (
		<div className="flex min-w-0 flex-col gap-1.5" data-preview-env-editor>
			{entries.map((entry, index) => (
				// The row is keyed on its position only. Keying it on `entry.name` (or on the
				// whole entry) would change the key on the first keystroke, and React answers a
				// changed key by destroying the focused input and building a new one — a name
				// could then only be entered by pasting. These rows carry no local state of their
				// own (every value lives in the parent's list), so a positional key costs nothing
				// when an entry is removed.
				<div key={index} className="flex min-w-0 items-center gap-1.5">
					<input
						value={entry.name}
						onChange={(event) => {
							const next = [...entries];
							const previous = next[index];
							if (previous === undefined) {
								return;
							}
							next[index] = { ...previous, name: event.target.value } as RuntimePreviewEnvEntry;
							onChange(next);
						}}
						placeholder="NAME"
						aria-label={`Environment variable ${index + 1} name`}
						className={cn(PREVIEW_INPUT_CLASS_NAME, "min-w-24 font-mono")}
					/>
					<NativeSelect
						size="sm"
						value={entry.kind}
						aria-label={`Environment variable ${index + 1} kind`}
						className="min-w-32"
						// `onChange`, not `onSelect`: React's onSelect is the text-selection
						// event and never fires for a <select>, so an onSelect handler here is
						// dead code — and the select is controlled, so a wrong choice would
						// snap straight back.
						onChange={(event) => {
							const kind = event.currentTarget.value === "secret_ref" ? "secret_ref" : "plain";
							const previous = entries[index];
							if (previous === undefined) {
								return;
							}
							const next = [...entries];
							next[index] =
								kind === "secret_ref"
									? {
											kind,
											name: previous.name,
											secretRef: previous.kind === "secret_ref" ? previous.secretRef : "",
										}
									: { kind, name: previous.name, value: previous.kind === "plain" ? previous.value : "" };
							onChange(next);
						}}
					>
						<option value="plain">Plain value</option>
						<option value="secret_ref">Secret reference</option>
					</NativeSelect>
					{entry.kind === "secret_ref" ? (
						<input
							value={entry.secretRef}
							onChange={(event) => {
								const next = [...entries];
								const previous = next[index];
								if (previous === undefined || previous.kind !== "secret_ref") {
									return;
								}
								next[index] = { ...previous, secretRef: event.target.value };
								onChange(next);
							}}
							placeholder="secret/name"
							aria-label={`Environment variable ${index + 1} secret reference`}
							className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
						/>
					) : (
						<input
							value={entry.value}
							onChange={(event) => {
								const next = [...entries];
								const previous = next[index];
								if (previous === undefined || previous.kind !== "plain") {
									return;
								}
								next[index] = { ...previous, value: event.target.value };
								onChange(next);
							}}
							placeholder="value"
							aria-label={`Environment variable ${index + 1} value`}
							className={cn(PREVIEW_INPUT_CLASS_NAME, "font-mono")}
						/>
					)}
					<Button
						variant="ghost"
						size="sm"
						icon={<X size={12} />}
						aria-label={`Remove ${entry.name.length > 0 ? entry.name : `environment variable ${index + 1}`}`}
						onClick={() => onChange(entries.filter((_, entryIndex) => entryIndex !== index))}
					/>
				</div>
			))}
			<Button
				variant="ghost"
				size="sm"
				icon={<Plus size={12} />}
				className="self-start"
				onClick={() => onChange([...entries, { kind: "plain", name: "", value: "" }])}
				data-preview-env-add
			>
				Add entry
			</Button>
		</div>
	);
}

/**
 * A titled, collapsible block. The Preview pane stacks three of them under the
 * frame (browser, logs, environment) and a side panel is short, so the two the
 * operator is not reading right now have to get out of the way without unmounting
 * what they contain.
 */
export function PreviewSection({
	id,
	title,
	subtitle,
	actions,
	defaultOpen = false,
	children,
}: {
	id: string;
	title: string;
	subtitle?: ReactNode;
	actions?: ReactNode;
	defaultOpen?: boolean;
	children: ReactNode;
}): React.ReactElement {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<Collapsible.Root open={open} onOpenChange={setOpen} data-preview-section={id}>
			<div className="flex min-w-0 items-center gap-1.5 border-t border-divider py-1">
				<Collapsible.Trigger asChild>
					<button
						type="button"
						className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm bg-transparent px-1 py-0.5 text-left text-[11px] font-medium uppercase tracking-wider text-text-secondary hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
						aria-expanded={open}
					>
						<ChevronRight size={12} className={cn("shrink-0 transition-transform", open && "rotate-90")} />
						{title}
					</button>
				</Collapsible.Trigger>
				{subtitle ? <span className="min-w-0 truncate text-[11px] text-text-tertiary">{subtitle}</span> : null}
				{actions ? <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div> : null}
			</div>
			<Collapsible.Content>
				<div className="flex min-w-0 flex-col gap-1.5 pb-2">{children}</div>
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

/** Space-separated argv, matching how the profile reports arguments. */
export function parsePreviewArgs(text: string): string[] {
	return text
		.split(/\s+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/** Comma-separated list (paths, writable paths) with empties dropped. */
export function parsePreviewList(text: string): string[] {
	return text
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}
