import { SendHorizontal } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";

/**
 * AA-ACTIVITY: the prompt box under an Activity transcript.
 *
 * Reading a run and steering it used to be two views: the transcript was read
 * only, so a reader who spotted the thing to fix had to switch to the terminal,
 * click into the screen, and retype the thought. This box keeps the reading
 * position and hands the text to the same session the transcript is showing.
 *
 * It is deliberately plain. There is no mode switch and no attachments: the
 * prompt travels to the CLI's own input, which is a line of text, and Kanban
 * cannot hand either agent an image mid-run. Enter sends because the reader came
 * here to say one thing; Shift+Enter composes a multi-line instruction, exactly
 * like the terminal.
 *
 * It never takes focus by itself. Opening a card leaves the keyboard to the card
 * hotkeys (arrow keys move between cards), and those are inert while a textarea
 * holds focus, so an auto-focused composer would cost the reader a shortcut they
 * were already using.
 */

/** The box grows with the draft up to this height, then scrolls. */
const COMPOSER_MAX_HEIGHT_PX = 160;

export interface TranscriptPromptComposerProps {
	/** Names the agent the text will reach, in the placeholder and the label. */
	agentLabel: string;
	value: string;
	onValueChange: (value: string) => void;
	/** Fires for the send button and Enter. */
	onSend: () => void;
	isSending: boolean;
	disabled?: boolean;
}

/**
 * Whether this key press is the reader submitting rather than a newline in
 * progress. Only an unmodified Enter submits: Shift (composing), and Option/Ctrl/Cmd
 * (terminal habits for inserting a newline) all keep typing. IME composition is
 * checked by the caller, because that flag lives on the native event.
 */
export function isTranscriptPromptSubmitKey(event: {
	key: string;
	shiftKey: boolean;
	altKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
}): boolean {
	return event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
}

export function TranscriptPromptComposer({
	agentLabel,
	value,
	onValueChange,
	onSend,
	isSending,
	disabled = false,
}: TranscriptPromptComposerProps): ReactElement {
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const canSend = !disabled && !isSending && value.trim().length > 0;

	const autoResize = useCallback(() => {
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		textarea.style.height = "auto";
		textarea.style.height = `${Math.min(textarea.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`;
	}, []);

	useEffect(autoResize, [autoResize, value]);

	const handleKeyDown = useCallback(
		(event: KeyboardEvent<HTMLTextAreaElement>) => {
			// An input method confirms a composition with the same Enter that would
			// otherwise send, and the draft at that moment is half a word: while
			// composing, the key belongs to the editor. `cline-chat-composer.tsx` makes
			// the same distinction for the same reason.
			if (event.nativeEvent.isComposing) {
				return;
			}
			if (!isTranscriptPromptSubmitKey(event)) {
				return;
			}
			// A newline the reader did not ask for is never typed either, so an inert
			// send still swallows the key instead of appending a stray line.
			event.preventDefault();
			if (canSend) {
				onSend();
			}
		},
		[canSend, onSend],
	);

	return (
		<div className="border-t border-border px-3 py-2">
			<div className="rounded-lg border border-border bg-surface-2 px-3 py-2 focus-within:border-border-focus">
				<textarea
					ref={textareaRef}
					value={value}
					onChange={(event) => {
						onValueChange(event.target.value);
					}}
					onKeyDown={handleKeyDown}
					rows={1}
					disabled={disabled}
					aria-label={`Send a prompt to ${agentLabel}`}
					placeholder={`Tell ${agentLabel} what to do next…`}
					className="w-full resize-none bg-transparent p-0 text-[13px] leading-5 text-text-primary placeholder:text-text-tertiary focus:outline-none disabled:opacity-50"
					style={{ maxHeight: COMPOSER_MAX_HEIGHT_PX }}
				/>
				<div className="mt-1.5 flex items-center gap-2">
					<span className="flex min-w-0 items-center gap-1 text-[11px] text-text-tertiary">
						<Kbd className="h-4 min-w-[16px] px-1 text-[10px]">↵</Kbd>
						<span>to send</span>
						<span className="px-0.5">·</span>
						<span>Shift+↵ for a new line</span>
					</span>
					<Button
						className="ml-auto shrink-0"
						variant="primary"
						size="sm"
						icon={isSending ? <Spinner size={12} /> : <SendHorizontal size={12} />}
						onClick={onSend}
						disabled={!canSend}
						aria-label={`Send prompt to ${agentLabel}`}
					>
						Send
					</Button>
				</div>
			</div>
		</div>
	);
}
