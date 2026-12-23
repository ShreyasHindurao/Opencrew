import type { ModelConfigView } from "../shared/types.ts";

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
  usage: { prompt?: number; completion?: number } | null;
  finishReason: string | null;
}

export class ModelNotConfiguredError extends Error {}
export class ProviderError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export interface StreamOptions {
  config: ModelConfig;
  messages: ChatMessage[];
  tools?: ToolDef[];
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  timeoutMs?: number;
}

/** OpenAI-compatible chat completions streaming adapter. */
export async function streamChat(opts: StreamOptions): Promise<StreamResult> {
  const { config, messages, tools, signal, onDelta } = opts;
  if (!config.baseUrl || !config.model) {
    throw new ModelNotConfiguredError(
      "No model is configured. Add a base URL, API key and model name in Model settings.",
    );
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), opts.timeoutMs ?? 180_000);
  const onOuterAbort = () => timeout.abort();
  signal.addEventListener("abort", onOuterAbort);

  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools && tools.length > 0) body.tools = tools;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: timeout.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    signal.removeEventListener("abort", onOuterAbort);
    if (signal.aborted) throw err;
    throw new ProviderError("Could not reach the model provider. Check the base URL and your connection.");
  }

  if (!res.ok) {
    clearTimeout(timer);
    signal.removeEventListener("abort", onOuterAbort);
    const text = await res.text().catch(() => "");
    let detail = "";
    try {
      const j = JSON.parse(text) as { error?: { message?: string } };
      detail = j.error?.message ?? "";
    } catch {
      detail = "";
    }
    // Never echo provider headers or the API key.
    const clean = detail.replace(/(sk-[A-Za-z0-9_-]{8,})/g, "[redacted]").slice(0, 200);
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError(`The model provider rejected the key.${clean ? ` ${clean}` : ""}`, 502);
    }
    if (res.status === 429) throw new ProviderError("The model provider is rate limited. Try again shortly.", 502);
    throw new ProviderError(`The model provider returned an error (${res.status}).${clean ? ` ${clean}` : ""}`, 502);
  }
  if (!res.body) {
    clearTimeout(timer);
    signal.removeEventListener("abort", onOuterAbort);
    throw new ProviderError("The model provider returned no stream.");
  }

  const result: StreamResult = { content: "", toolCalls: [], usage: null, finishReason: null };
  const partialCalls = new Map<number, ToolCall>();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleData = (payload: string) => {
    if (payload === "[DONE]") return;
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.usage) {
      result.usage = {
        prompt: json.usage.prompt_tokens,
        completion: json.usage.completion_tokens,
      };
    }
    const choice = json.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) result.finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content.length > 0) {
      result.content += delta.content;
      onDelta(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let cur = partialCalls.get(idx);
        if (!cur) {
          cur = { id: tc.id ?? `call_${idx}`, name: "", arguments: "" };
          partialCalls.set(idx, cur);
        }
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const chunk of parts) {
        for (const line of chunk.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          handleData(line.slice(5).trim());
        }
      }
    }
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith("data:")) handleData(line.slice(5).trim());
      }
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onOuterAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  result.toolCalls = [...partialCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return result;
}

export function modelConfigured(config: Partial<ModelConfig> | null): config is ModelConfig {
  return Boolean(config && config.baseUrl && config.model);
}

export function viewModelConfig(config: Partial<ModelConfig> | null, source: ModelConfigView["source"]): ModelConfigView {
  return {
    baseUrl: config?.baseUrl ?? "",
    model: config?.model ?? "",
    hasKey: Boolean(config?.apiKey),
    configured: Boolean(config?.baseUrl && config?.model),
    source,
  };
}
