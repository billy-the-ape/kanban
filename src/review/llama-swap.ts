// AUTOREV-04: direct llama-swap inference client for the local auto-review
// worker.
//
// Call llama-swap directly with the configured local endpoint; do NOT route
// through ai-gateway. Reusing an inference instance is allowed only after
// checking endpoint access and model capacity. The reviewer model/provider
// configuration is separate from task-session state.

export interface LlamaSwapConfig {
	/** Local inference endpoint (e.g. "http://localhost:8081"). */
	completionsUrl: string;
	/** Model identifier. */
	model: string;
	/** Optional API key for the endpoint. */
	apiKey?: string;
	/** Request timeout (ms). */
	timeoutMs?: number;
}

export interface LlamaSwapCompletionRequest {
	messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
	/** Maximum tokens to generate. */
	maxTokens?: number;
	/** Temperature (0-2). */
	temperature?: number;
	/** Stop sequences. */
	stop?: string[];
	/** Response format: JSON schema for structured output. */
	responseFormat?: { type: "json_object" | "json_schema"; schema?: unknown };
}

export interface LlamaSwapCompletionResult {
	ok: boolean;
	/** Generated content. */
	content: string;
	/** Finish reason. */
	finishReason: string | null;
	/** Error message when not ok. */
	error: string | null;
}

const DEFAULT_TIMEOUT_MS = 120_000; // 2 minutes

/**
 * Call llama-swap directly with the configured local endpoint.
 * Does NOT route through ai-gateway.
 */
export async function callLlamaSwap(
	config: LlamaSwapConfig,
	request: LlamaSwapCompletionRequest,
	signal?: AbortSignal,
): Promise<LlamaSwapCompletionResult> {
	const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const url = new URL(`${config.completionsUrl.replace(/\/+$/, "")}/v1/chat/completions`);

	const body: Record<string, unknown> = {
		model: config.model,
		messages: request.messages,
	};
	if (request.maxTokens !== undefined) {
		body.max_tokens = request.maxTokens;
	}
	if (request.temperature !== undefined) {
		body.temperature = request.temperature;
	}
	if (request.stop !== undefined) {
		body.stop = request.stop;
	}
	if (request.responseFormat !== undefined) {
		body.response_format = request.responseFormat;
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (config.apiKey) {
		headers.Authorization = `Bearer ${config.apiKey}`;
	}

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
	const onCancel = () => controller.abort();
	if (signal) {
		if (signal.aborted) {
			controller.abort();
		} else {
			signal.addEventListener("abort", onCancel, { once: true });
		}
	}

	try {
		const response = await fetch(url.toString(), {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		if (!response.ok) {
			const errorText = await response.text().catch(() => "");
			return {
				ok: false,
				content: "",
				finishReason: null,
				error: `llama-swap request failed: HTTP ${response.status} ${errorText.slice(0, 500)}`,
			};
		}
		const data = (await response.json()) as {
			choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
		};
		const choice = data.choices?.[0];
		if (!choice || typeof choice.message?.content !== "string") {
			return {
				ok: false,
				content: "",
				finishReason: null,
				error: "llama-swap returned no content",
			};
		}
		return {
			ok: true,
			content: choice.message.content,
			finishReason: choice.finish_reason ?? null,
			error: null,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			content: "",
			finishReason: null,
			error: `llama-swap request error: ${message}`,
		};
	} finally {
		clearTimeout(timeoutId);
		if (signal) {
			signal.removeEventListener("abort", onCancel);
		}
	}
}

/**
 * Check endpoint access and model capacity before reusing an inference
 * instance. Returns true when the endpoint is reachable and the model is
 * loaded.
 */
export async function checkLlamaSwapCapacity(
	config: LlamaSwapConfig,
): Promise<{ accessible: boolean; modelLoaded: boolean; error: string | null }> {
	const url = new URL(`${config.completionsUrl.replace(/\/+$/, "")}/v1/models`);
	const headers: Record<string, string> = {};
	if (config.apiKey) {
		headers.Authorization = `Bearer ${config.apiKey}`;
	}
	try {
		const response = await fetch(url.toString(), {
			headers,
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) {
			return { accessible: false, modelLoaded: false, error: `HTTP ${response.status}` };
		}
		const data = (await response.json()) as { data?: Array<{ id?: string }> };
		const models = data.data ?? [];
		const modelLoaded = models.some((m) => m.id === config.model);
		return { accessible: true, modelLoaded, error: null };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { accessible: false, modelLoaded: false, error: message };
	}
}
