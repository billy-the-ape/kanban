// ER-03: the embedded browser.
//
// One invariant drives this file: the wrapper never reaches into the framed
// document. It does not read its DOM, its URL, or its history, and it never
// evaluates anything it receives from it — the preview is the task's own code,
// which is untrusted by construction and only *isolated* by being a different
// origin. So every navigation the toolbar performs goes through a target named
// browsing context (a synthetic anchor click or the gateway's form POST), never
// through `contentWindow`, and what the pane can honestly observe is narrow:
// whether a load event ever arrived, and what the runtime reports.
//
// Two consequences worth stating out loud:
//
// * "Loaded" is not "the app is up". Kanban's own readiness check only proves
//   something answers HTTP on the runner's internal port, so a dev server that is
//   still compiling passes it; the pane says so instead of claiming a health the
//   load event cannot establish.
// * Reload and Home both navigate to the *entry path* Kanban is allowed to know,
//   because a cross-origin frame's current URL is exactly the thing the wrapper
//   may not read. Ordinary links and client-side routing keep working inside the
//   frame — they just stay invisible here, which is the point.

import { ExternalLink, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PreviewNotice } from "@/components/shared/preview-environment-primitives";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { buildPreviewFrameName, submitPreviewBootstrap } from "@/preview/preview-bootstrap";
import { describePreviewHost, PREVIEW_FRAME_ALLOW, PREVIEW_FRAME_SANDBOX } from "@/preview/preview-view-model";

/**
 * How long to wait for a load event after authorizing the frame before saying
 * anything. This is not a readiness budget and never claims the app is up: it is
 * only long enough to separate "the browser refused to embed this origin" — which
 * fires no event the parent may ever see — from a slow first compile, and it errs
 * toward saying nothing.
 */
const FRAME_LOAD_OBSERVATION_MS = 10_000;

export interface PreviewFrameAuthorization {
	/** Clean preview origin (never contains the grant). */
	url: string;
	bootstrapUrl: string;
	grant: string;
	generationId: string;
}

export function PreviewFrame({
	authorization,
	previewLabel,
	reason,
	mobile,
	onOpen,
	onOpenInNewTab,
}: {
	authorization: PreviewFrameAuthorization | null;
	/** Names what is embedded, for the frame's accessible title. */
	previewLabel: string;
	/** Why nothing is embedded yet (or why it cannot be). */
	reason: string | null;
	mobile: boolean;
	onOpen: () => void;
	onOpenInNewTab: () => void;
}): React.ReactElement {
	const [phase, setPhase] = useState<"bootstrapping" | "loaded">("bootstrapping");
	const [observedNothing, setObservedNothing] = useState(false);
	const submittedGrantRef = useRef<string | null>(null);
	// Load observation is counted per **iframe element**, never "the first one": the blank
	// document the iframe starts on fires a load whenever the browser feels like it — before
	// or after this component's effect — and Reload/"Authorize again" reuse this very element
	// (`key` is generation:id/url, and neither changes on a re-authorize), so a rule that
	// swallowed one load would swallow the real one and then claim the frame never loaded.
	// Instead: count loads, snapshot the count when a grant is posted, and call the frame
	// loaded once a load arrives *after* that snapshot.
	const loadCountRef = useRef(0);
	const loadsAtGrantRef = useRef(0);
	const timerRef = useRef<number | null>(null);
	const grant = authorization?.grant ?? null;
	const generationId = authorization?.generationId ?? null;

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			window.clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	// One POST per grant, fired as the frame mounts so the grant's 60-second life
	// is not spent waiting on a render. Re-submitting on a re-render would burn a
	// redemption that can only answer "already used", so the grant itself is the
	// key.
	useEffect(() => {
		if (!authorization || grant === null || grant === submittedGrantRef.current) {
			return;
		}
		submittedGrantRef.current = grant;
		loadsAtGrantRef.current = loadCountRef.current;
		setObservedNothing(false);
		setPhase("bootstrapping");
		const posted = submitPreviewBootstrap({
			bootstrapUrl: authorization.bootstrapUrl,
			grant,
			target: buildPreviewFrameName(authorization.generationId),
		});
		if (!posted.ok) {
			setObservedNothing(true);
		}
	}, [authorization, grant]);

	// A different generation (or none) drops every trace of the previous frame:
	// neither its page nor its observation survives the switch.
	const previousGenerationRef = useRef<string | null>(generationId);
	useEffect(() => {
		if (previousGenerationRef.current === generationId) {
			return;
		}
		previousGenerationRef.current = generationId;
		submittedGrantRef.current = null;
		// A new element (or no frame at all) restarts the count from nothing.
		loadCountRef.current = 0;
		loadsAtGrantRef.current = 0;
		setObservedNothing(false);
		setPhase("bootstrapping");
	}, [generationId]);

	useEffect(() => {
		if (phase !== "bootstrapping" || grant === null) {
			clearTimer();
			return;
		}
		clearTimer();
		timerRef.current = window.setTimeout(() => setObservedNothing(true), FRAME_LOAD_OBSERVATION_MS);
		return clearTimer;
	}, [phase, grant, clearTimer]);

	useEffect(() => clearTimer, [clearTimer]);

	if (authorization === null) {
		return (
			<div
				className="kb-empty-state-center flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center"
				data-testid="preview-frame-placeholder"
			>
				<p className="m-0 max-w-md text-xs leading-relaxed text-text-secondary">
					{reason ??
						"Nothing is embedded yet. Opening the preview asks Kanban for a single-use authorization for this generation."}
				</p>
				<Button
					size={mobile ? "md" : "sm"}
					variant="primary"
					onClick={onOpen}
					className={mobile ? "min-h-11" : undefined}
					data-preview-open
				>
					Open preview
				</Button>
			</div>
		);
	}

	const frameName = buildPreviewFrameName(authorization.generationId);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="preview-frame-shell">
			{phase === "bootstrapping" ? (
				<div
					className="flex items-center gap-2 border-b border-divider px-2 py-1 text-[11px] text-text-secondary"
					role="status"
					data-preview-frame-status
				>
					<Spinner size={11} />
					Opening the preview origin…
				</div>
			) : null}
			{observedNothing ? (
				<div className="flex flex-col gap-1.5 border-b border-divider p-2" data-preview-frame-unobserved>
					<PreviewNotice
						tone="warning"
						text="Kanban has not seen this frame load. It is not always a failure — a first compile looks like this too — but a browser that refuses to embed the origin stays exactly like this, and Kanban cannot read a cross-origin frame to tell you which. Check the app's CSP frame-ancestors (it must admit the Kanban origin) and that this device can reach the gateway host."
					/>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							size="sm"
							variant="ghost"
							icon={<ShieldAlert size={12} />}
							onClick={onOpen}
							className={mobile ? "min-h-11" : undefined}
						>
							Authorize again
						</Button>
						<Button
							size="sm"
							variant="ghost"
							icon={<ExternalLink size={12} />}
							onClick={onOpenInNewTab}
							className={mobile ? "min-h-11" : undefined}
						>
							Open in new tab
						</Button>
					</div>
				</div>
			) : null}
			<iframe
				key={`${authorization.generationId}:${authorization.url}`}
				name={frameName}
				title={`Preview of ${previewLabel}`}
				src="about:blank"
				sandbox={PREVIEW_FRAME_SANDBOX}
				allow={PREVIEW_FRAME_ALLOW}
				referrerPolicy="no-referrer"
				onLoad={() => {
					loadCountRef.current += 1;
					// Any load after the grant went out is the frame having loaded
					// *something*. It is deliberately not a claim that the app is up —
					// the note under the frame says exactly that — because a parent may
					// not read a cross-origin document to tell the two apart.
					if (loadCountRef.current > loadsAtGrantRef.current) {
						setPhase("loaded");
						setObservedNothing(false);
					}
				}}
				className="min-h-0 w-full flex-1 border-0 bg-surface-1"
				data-testid="preview-frame"
			/>
			<p
				className="m-0 border-t border-divider px-2 py-1 text-[10px] leading-relaxed text-text-tertiary"
				data-preview-frame-note
			>
				Loaded on {describePreviewHost(authorization.url)}. The runtime's readiness check only proves the app
				answers HTTP, so a still-compiling app can render here; Kanban cannot read anything inside the frame.
			</p>
		</div>
	);
}
