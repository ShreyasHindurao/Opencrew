import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ModelInfo,
  ProviderHealth,
  ProviderInfo,
  ProviderKind,
  ProviderPreset,
} from "../shared/types.ts";
import { AppError, type Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { Vault } from "./vault.ts";
import { ProviderError, type ChatMessage, type StreamResult, type ToolDef } from "./model.ts";
import { redactSecrets } from "./redact.ts";

export type { ProviderKind };

export interface ResolvedModel {
  ref: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  maxOutput: number | null;
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  supportsReasoning: boolean | null;
  inputPrice: number | null;
  outputPrice: number | null;
}

export interface RemoteModel {
  id: string;
  displayName?: string;
  contextWindow?: number | null;
  maxOutput?: number | null;
  supportsTools?: boolean | null;
  supportsVision?: boolean | null;
  supportsReasoning?: boolean | null;
  inputPrice?: number | null;
  outputPrice?: number | null;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    keyRequired: true,
    description: "OpenAI API (OpenAI-compatible chat completions).",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    keyRequired: true,
    description: "Anthropic Messages API.",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyRequired: true,
    description: "Google Gemini generateContent streaming API.",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    kind: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    keyRequired: true,
    description: "OpenRouter (OpenAI-compatible) with many hosted models.",
  },
  {
    id: "omniroute",
    name: "OmniRoute",
    kind: "openai",
    baseUrl: "",
    keyRequired: true,
    description: "OpenAI-compatible router. Enter the base URL from your OmniRoute install.",
  },
  {
    id: "ollama",
    name: "Ollama",
    kind: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    keyRequired: false,
    description: "Local Ollama server (OpenAI-compatible endpoint).",
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    kind: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    keyRequired: false,
    description: "Local LM Studio server (OpenAI-compatible endpoint).",
  },
  {
    id: "custom-openai",
    name: "Custom OpenAI-compatible",
    kind: "openai",
    baseUrl: "",
    keyRequired: false,
    description: "Any endpoint that speaks the OpenAI chat completions API.",
  },
  {
    id: "custom-anthropic",
    name: "Custom Anthropic-compatible",
    kind: "anthropic",
    baseUrl: "",
    keyRequired: false,
    description: "Any endpoint that speaks the Anthropic Messages API.",
  },
];

const CURATED: Record<string, RemoteModel[]> = {
  openai: [
    { id: "gpt-4o-mini", displayName: "GPT-4o mini", contextWindow: 128000, maxOutput: 16384, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 0.15, outputPrice: 0.6 },
    { id: "gpt-4o", displayName: "GPT-4o", contextWindow: 128000, maxOutput: 16384, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 2.5, outputPrice: 10 },
  ],
  anthropic: [
    { id: "claude-3-5-sonnet-latest", displayName: "Claude 3.5 Sonnet", contextWindow: 200000, maxOutput: 8192, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 3, outputPrice: 15 },
    { id: "claude-3-5-haiku-latest", displayName: "Claude 3.5 Haiku", contextWindow: 200000, maxOutput: 8192, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 0.8, outputPrice: 4 },
  ],
  gemini: [
    { id: "gemini-2.0-flash", displayName: "Gemini 2.0 Flash", contextWindow: 1048576, maxOutput: 8192, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 0.1, outputPrice: 0.4 },
    { id: "gemini-1.5-pro", displayName: "Gemini 1.5 Pro", contextWindow: 2097152, maxOutput: 8192, supportsTools: true, supportsVision: true, supportsReasoning: false, inputPrice: 1.25, outputPrice: 5 },
  ],
  ollama: [{ id: "llama3.1", displayName: "Llama 3.1", supportsTools: null, contextWindow: null, maxOutput: null }],
};

const BLOCKED_HOSTS = new Set([
  "metadata.google.internal",
  "metadata",
  "169.254.169.254",
  "100.100.100.200",
  "0.0.0.0",
]);

/** Validate a provider/MCP base URL. Blocks link-local and cloud metadata hosts. */
export function validateBaseUrl(raw: string): string {
  const text = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!text) return "";
  if (text.length > 500) throw new AppError(400, "The base URL is too long.");
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new AppError(400, "Base URL must be a valid http:// or https:// address.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new AppError(400, "Base URL must start with http:// or https://.");
  }
  if (u.username || u.password) throw new AppError(400, "Do not put user names or passwords in the base URL.");
  const host = u.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host) || /^169\.254\./.test(host) || /^fe80:/i.test(host) || /^fd00:ec2/i.test(host)) {
    throw new AppError(400, "That host is a link-local or metadata address and is not allowed.");
  }
  return text;
}

export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

const providerKinds: ProviderKind[] = ["openai", "anthropic", "gemini"];

function nowMs(): number {
  return Date.now();
}

function cleanDetail(text: string): string {
  return redactSecrets(String(text ?? "")).replace(/\s+/g, " ").trim().slice(0, 240);
}

async function requestWithTimeout(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort);
  }
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ProviderError("Could not reach the model provider. Check the base URL and your connection.");
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

class HttpStatusError extends ProviderError {
  providerStatus: number;
  constructor(status: number, message: string) {
    super(message, 502);
    this.providerStatus = status;
  }
}

async function failFromResponse(res: Response): Promise<never> {
  const raw = await res.text().catch(() => "");
  let detail = "";
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    if (typeof j.error === "string") detail = j.error;
    else if (j.error && typeof j.error.message === "string") detail = j.error.message;
    else if (typeof j.message === "string") detail = j.message;
  } catch {
    detail = "";
  }
  const clean = detail ? ` ${cleanDetail(detail)}` : "";
  if (res.status === 401 || res.status === 403) {
    throw new HttpStatusError(res.status, `The model provider rejected the key.${clean}`);
  }
  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after");
    const extra = retryAfter ? ` Retry after ${retryAfter} seconds.` : "";
    throw new HttpStatusError(429, `The model provider is rate limited.${extra}`);
  }
  throw new HttpStatusError(res.status, `The model provider returned an error (${res.status}).${clean}`);
}

async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string, event: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const flushBlock = (block: string) => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) onData(dataLines.join("\n"), event);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const block of parts) flushBlock(block);
    }
    if (buffer.trim()) flushBlock(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== undefined && v !== "" ? n : null;
}

function boolOrNull(v: unknown): boolean | null {
  if (v === true || v === false) return v;
  return null;
}

/** Fetch the remote model list for a provider. Throws ProviderError on failure. */
export async function listRemoteModels(
  provider: { kind: ProviderKind; baseUrl: string },
  apiKey: string,
  timeoutMs = 10_000,
): Promise<RemoteModel[]> {
  const base = provider.baseUrl.replace(/\/+$/, "");
  if (!base) throw new ProviderError("Missing base URL. Add the provider base URL first.");
  let url: string;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (provider.kind === "openai") {
    url = `${base}/models`;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  } else if (provider.kind === "anthropic") {
    url = `${base}/models`;
    if (apiKey) headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    url = `${base}/models?pageSize=200`;
    if (apiKey) headers["x-goog-api-key"] = apiKey;
  }
  const res = await requestWithTimeout(url, { method: "GET", headers }, undefined, timeoutMs);
  if (!res.ok) await failFromResponse(res);
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new ProviderError("The provider model list was not valid JSON.");
  }
  const out: RemoteModel[] = [];
  if (provider.kind === "gemini") {
    const list = Array.isArray(json?.models) ? json.models : [];
    for (const m of list) {
      if (!m || typeof m.name !== "string") continue;
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (methods.length > 0 && !methods.includes("generateContent")) continue;
      const id = m.name.replace(/^models\//, "");
      out.push({
        id,
        displayName: typeof m.displayName === "string" ? m.displayName : id,
        contextWindow: numOrNull(m.inputTokenLimit),
        maxOutput: numOrNull(m.outputTokenLimit),
        supportsTools: null,
        supportsVision: null,
        supportsReasoning: null,
      });
    }
    return out;
  }
  const data = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : null;
  if (!data) throw new ProviderError("The provider did not return a model list.");
  for (const m of data) {
    if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
    const id = m.id.trim();
    let supportsTools: boolean | null = null;
    if (Array.isArray(m.supported_parameters)) supportsTools = m.supported_parameters.includes("tools");
    else if (typeof m.tools === "boolean") supportsTools = m.tools;
    else if (Array.isArray(m.capabilities) && typeof m.capabilities.tools === "boolean") supportsTools = m.capabilities.tools;
    const pricing = m.pricing && typeof m.pricing === "object" ? m.pricing : null;
    let inputPrice: number | null = null;
    let outputPrice: number | null = null;
    if (pricing) {
      const p = Number(pricing.prompt);
      const c = Number(pricing.completion);
      if (Number.isFinite(p) && p >= 0) inputPrice = p * 1_000_000;
      if (Number.isFinite(c) && c >= 0) outputPrice = c * 1_000_000;
    }
    out.push({
      id,
      displayName: typeof m.display_name === "string" && m.display_name ? m.display_name : typeof m.name === "string" && m.name ? m.name : id,
      contextWindow: numOrNull(m.context_length ?? m.context_window ?? m.max_context_length),
      maxOutput: numOrNull(m.max_output_tokens ?? m.max_completion_tokens),
      supportsTools,
      supportsVision: typeof m.supports_vision === "boolean" ? m.supports_vision : null,
      supportsReasoning: typeof m.supports_reasoning === "boolean" ? m.supports_reasoning : null,
      inputPrice,
      outputPrice,
    });
  }
  return out;
}

function toolSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toolSchemaForGemini);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = toolSchemaForGemini(v);
  }
  return out;
}

interface StreamCallOpts {
  model: ResolvedModel;
  messages: ChatMessage[];
  tools?: ToolDef[];
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  timeoutMs?: number;
}

async function streamOpenAi(opts: StreamCallOpts): Promise<StreamResult> {
  const { model, messages, tools, signal, onDelta } = opts;
  const url = `${model.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body: Record<string, unknown> = {
    model: model.modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools && tools.length > 0) body.tools = tools;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`;
  const res = await requestWithTimeout(url, { method: "POST", headers, body: JSON.stringify(body) }, signal, opts.timeoutMs ?? 180_000);
  if (!res.ok) await failFromResponse(res);
  if (!res.body) throw new ProviderError("The model provider returned no stream.");
  const result: StreamResult = { content: "", toolCalls: [], usage: null, finishReason: null };
  const partialCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let streamError: string | null = null;
  await consumeSse(res.body, (payload) => {
    if (payload === "[DONE]") return;
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.error) {
      streamError = cleanDetail(json.error.message ?? String(json.error));
      return;
    }
    if (json.usage) {
      result.usage = { prompt: json.usage.prompt_tokens, completion: json.usage.completion_tokens };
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
  });
  if (streamError) throw new ProviderError(`The model provider stream failed: ${streamError}`);
  result.toolCalls = [...partialCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({ ...v }));
  return result;
}

async function streamAnthropic(opts: StreamCallOpts): Promise<StreamResult> {
  const { model, messages, tools, signal, onDelta } = opts;
  const systemParts: string[] = [];
  const converted: { role: "user" | "assistant"; content: any[] }[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      converted.push({ role: "user", content: [{ type: "text", text: m.content }] });
      continue;
    }
    if (m.role === "assistant") {
      const content: any[] = [];
      if (m.content.trim()) content.push({ type: "text", text: m.content });
      for (const tc of m.tool_calls ?? []) {
        content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: parseJsonObject(tc.function.arguments) });
      }
      if (content.length === 0) content.push({ type: "text", text: " " });
      converted.push({ role: "assistant", content });
      continue;
    }
    if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.tool_call_id ?? "", content: m.content || "(no output)" };
      const last = converted[converted.length - 1];
      if (last && last.role === "user" && last.content.every((b) => b.type === "tool_result")) last.content.push(block);
      else converted.push({ role: "user", content: [block] });
    }
  }
  // Anthropic requires the first message to be from the user.
  if (converted.length === 0 || converted[0].role !== "user") {
    converted.unshift({ role: "user", content: [{ type: "text", text: "(conversation continues)" }] });
  }
  const body: Record<string, unknown> = {
    model: model.modelId,
    max_tokens: Math.min(model.maxOutput ?? 4096, 8192),
    messages: converted,
    stream: true,
  };
  if (systemParts.length) body.system = systemParts.join("\n\n");
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }
  const url = `${model.baseUrl.replace(/\/+$/, "")}/messages`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (model.apiKey) headers["x-api-key"] = model.apiKey;
  const res = await requestWithTimeout(url, { method: "POST", headers, body: JSON.stringify(body) }, signal, opts.timeoutMs ?? 180_000);
  if (!res.ok) await failFromResponse(res);
  if (!res.body) throw new ProviderError("The model provider returned no stream.");
  const result: StreamResult = { content: "", toolCalls: [], usage: null, finishReason: null };
  const partialCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let streamError: string | null = null;
  await consumeSse(res.body, (payload) => {
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.type === "error") {
      streamError = cleanDetail(json.error?.message ?? "stream error");
      return;
    }
    if (json.type === "message_start") {
      const usage = json.message?.usage;
      if (usage) {
        result.usage = {
          prompt: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
          completion: result.usage?.completion,
        };
      }
      return;
    }
    if (json.type === "content_block_start") {
      const index = Number(json.index ?? 0);
      const block = json.content_block;
      if (block?.type === "tool_use") {
        partialCalls.set(index, { id: block.id ?? `call_${index}`, name: block.name ?? "", arguments: "" });
      }
      return;
    }
    if (json.type === "content_block_delta") {
      const delta = json.delta;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        result.content += delta.text;
        onDelta(delta.text);
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const cur = partialCalls.get(Number(json.index ?? 0));
        if (cur) cur.arguments += delta.partial_json;
      }
      return;
    }
    if (json.type === "message_delta") {
      if (json.delta?.stop_reason) result.finishReason = json.delta.stop_reason;
      if (json.usage && typeof json.usage.output_tokens === "number") {
        result.usage = { prompt: result.usage?.prompt, completion: json.usage.output_tokens };
      }
    }
  });
  if (streamError) throw new ProviderError(`The model provider stream failed: ${streamError}`);
  result.toolCalls = [...partialCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({ ...v }));
  return result;
}

async function streamGemini(opts: StreamCallOpts): Promise<StreamResult> {
  const { model, messages, tools, signal, onDelta } = opts;
  const systemParts: string[] = [];
  const contents: { role: "user" | "model"; parts: any[] }[] = [];
  const toolNameById = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "system") {
      if (m.content.trim()) systemParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
      continue;
    }
    if (m.role === "assistant") {
      const parts: any[] = [];
      if (m.content.trim()) parts.push({ text: m.content });
      for (const tc of m.tool_calls ?? []) {
        toolNameById.set(tc.id, tc.function.name);
        parts.push({ functionCall: { name: tc.function.name, args: parseJsonObject(tc.function.arguments) } });
      }
      if (parts.length === 0) parts.push({ text: " " });
      contents.push({ role: "model", parts });
      continue;
    }
    if (m.role === "tool") {
      const name = toolNameById.get(m.tool_call_id ?? "") ?? "tool";
      const part = { functionResponse: { name, response: { result: m.content || "(no output)" } } };
      const last = contents[contents.length - 1];
      if (last && last.role === "user" && last.parts.every((p) => p.functionResponse)) last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
    }
  }
  if (contents.length === 0 || contents[0].role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: "(conversation continues)" }] });
  }
  const body: Record<string, unknown> = { contents };
  if (systemParts.length) body.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  if (tools && tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: toolSchemaForGemini(t.function.parameters),
        })),
      },
    ];
  }
  const base = model.baseUrl.replace(/\/+$/, "");
  const url = `${base}/models/${encodeURIComponent(model.modelId)}:streamGenerateContent?alt=sse`;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
  if (model.apiKey) headers["x-goog-api-key"] = model.apiKey;
  const res = await requestWithTimeout(url, { method: "POST", headers, body: JSON.stringify(body) }, signal, opts.timeoutMs ?? 180_000);
  if (!res.ok) await failFromResponse(res);
  if (!res.body) throw new ProviderError("The model provider returned no stream.");
  const result: StreamResult = { content: "", toolCalls: [], usage: null, finishReason: null };
  let callCounter = 0;
  let streamError: string | null = null;
  await consumeSse(res.body, (payload) => {
    if (!payload || payload === "[DONE]") return;
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.error) {
      streamError = cleanDetail(json.error.message ?? String(json.error));
      return;
    }
    if (json.promptFeedback?.blockReason) {
      streamError = `Prompt blocked: ${cleanDetail(String(json.promptFeedback.blockReason))}`;
      return;
    }
    if (json.usageMetadata) {
      result.usage = {
        prompt: typeof json.usageMetadata.promptTokenCount === "number" ? json.usageMetadata.promptTokenCount : undefined,
        completion: typeof json.usageMetadata.candidatesTokenCount === "number" ? json.usageMetadata.candidatesTokenCount : undefined,
      };
    }
    const cand = json.candidates?.[0];
    if (!cand) return;
    if (cand.finishReason) result.finishReason = String(cand.finishReason).toLowerCase();
    for (const part of cand.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.length > 0) {
        result.content += part.text;
        onDelta(part.text);
      }
      if (part.functionCall && typeof part.functionCall.name === "string") {
        callCounter += 1;
        result.toolCalls.push({
          id: `call_${callCounter}`,
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        });
      }
    }
  });
  if (streamError) throw new ProviderError(`The model provider stream failed: ${streamError}`);
  return result;
}

export async function streamWithProvider(opts: StreamCallOpts): Promise<StreamResult> {
  const { model } = opts;
  if (!model.baseUrl) throw new ProviderError("Missing base URL. Add the provider base URL in Settings.");
  if (model.providerKind === "anthropic") return streamAnthropic(opts);
  if (model.providerKind === "gemini") return streamGemini(opts);
  return streamOpenAi(opts);
}

interface ProviderRow {
  id: string;
  slug: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  enabled: number;
  key_required: number;
  created_at: number;
  updated_at: number;
}

interface ModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  context_window: number | null;
  max_output: number | null;
  supports_tools: number | null;
  supports_vision: number | null;
  supports_reasoning: number | null;
  supports_streaming: number;
  input_price: number | null;
  output_price: number | null;
  source: string;
  last_checked: number | null;
}

const MODEL_COLS =
  "id, provider_id, model_id, display_name, context_window, max_output, supports_tools, supports_vision, supports_reasoning, supports_streaming, input_price, output_price, source, last_checked";

function toBoolInt(v: boolean | null | undefined): number | null {
  return v === true ? 1 : v === false ? 0 : null;
}

export class ProviderRegistry {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  vault: Vault;

  constructor(db: DatabaseSync, store: Store, events: EventHub, vault: Vault) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.vault = vault;
  }

  presets(): ProviderPreset[] {
    return PROVIDER_PRESETS;
  }

  private raw(id: string): ProviderRow {
    const row = this.db.prepare(`SELECT * FROM providers WHERE id = ?`).get(id) as ProviderRow | undefined;
    if (!row) throw new AppError(404, "Provider not found.");
    return row;
  }

  private healthRow(id: string): ProviderHealth | null {
    const row = this.db.prepare(`SELECT * FROM provider_health WHERE provider_id = ?`).get(id) as
      | { status: ProviderHealth["status"]; message: string; latency_ms: number | null; checked_at: number }
      | undefined;
    if (!row) return null;
    return { status: row.status, message: row.message, latencyMs: row.latency_ms, checkedAt: row.checked_at };
  }

  private saveHealth(id: string, health: ProviderHealth): void {
    this.db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, message, latency_ms, checked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET status = excluded.status, message = excluded.message,
           latency_ms = excluded.latency_ms, checked_at = excluded.checked_at`,
      )
      .run(id, health.status, health.message, health.latencyMs, health.checkedAt);
  }

  private audit(type: string, summary: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
      .run(randomUUID(), type, summary, JSON.stringify(data), nowMs());
  }

  private view(row: ProviderRow): ProviderInfo {
    const secret = this.vault.secretMeta(`provider:${row.id}`);
    const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM models WHERE provider_id = ?`).get(row.id) as { c: number }).c;
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      kind: row.kind,
      baseUrl: row.base_url,
      enabled: Boolean(row.enabled),
      keyRequired: Boolean(row.key_required),
      hasKey: secret.configured,
      keyHint: secret.last4 ? `••••${secret.last4}` : null,
      health: this.healthRow(row.id),
      modelCount: count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listProviders(): ProviderInfo[] {
    const rows = this.db.prepare(`SELECT * FROM providers ORDER BY created_at ASC`).all() as unknown as ProviderRow[];
    return rows.map((r) => this.view(r));
  }

  getProvider(id: string): ProviderInfo {
    return this.view(this.raw(id));
  }

  private upsertModel(providerId: string, m: RemoteModel, source: "discovered" | "curated", checkedAt: number): void {
    const existing = this.db
      .prepare(`SELECT ${MODEL_COLS} FROM models WHERE provider_id = ? AND model_id = ?`)
      .get(providerId, m.id) as ModelRow | undefined;
    const ctx = m.contextWindow !== undefined ? m.contextWindow : (existing?.context_window ?? null);
    const maxOut = m.maxOutput !== undefined ? m.maxOutput : (existing?.max_output ?? null);
    const tools = m.supportsTools !== undefined ? toBoolInt(m.supportsTools) : (existing?.supports_tools ?? null);
    const vision = m.supportsVision !== undefined ? toBoolInt(m.supportsVision) : (existing?.supports_vision ?? null);
    const reasoning = m.supportsReasoning !== undefined ? toBoolInt(m.supportsReasoning) : (existing?.supports_reasoning ?? null);
    const inPrice = m.inputPrice !== undefined && m.inputPrice !== null ? m.inputPrice : (existing?.input_price ?? null);
    const outPrice = m.outputPrice !== undefined && m.outputPrice !== null ? m.outputPrice : (existing?.output_price ?? null);
    const display = m.displayName || m.id;
    if (existing) {
      this.db
        .prepare(
          `UPDATE models SET display_name = ?, context_window = ?, max_output = ?, supports_tools = ?, supports_vision = ?,
             supports_reasoning = ?, input_price = ?, output_price = ?, source = ?, last_checked = ? WHERE id = ?`,
        )
        .run(display, ctx, maxOut, tools, vision, reasoning, inPrice, outPrice, source, checkedAt, existing.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO models (id, provider_id, model_id, display_name, context_window, max_output, supports_tools,
             supports_vision, supports_reasoning, supports_streaming, input_price, output_price, source, last_checked)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), providerId, m.id, display, ctx, maxOut, tools, vision, reasoning, inPrice, outPrice, source, checkedAt);
    }
  }

  private ensureCurated(row: ProviderRow): void {
    const count = (this.db.prepare(`SELECT COUNT(*) AS c FROM models WHERE provider_id = ?`).get(row.id) as { c: number }).c;
    if (count > 0) return;
    const list = CURATED[row.slug] ?? [];
    const now = nowMs();
    for (const m of list) this.upsertModel(row.id, m, "curated", now);
  }

  private setDefaultIfMissing(row: ProviderRow): void {
    const current = this.store.getSetting("default_model");
    if (current && this.resolveRef(current)) return;
    const first = this.db
      .prepare(`SELECT ${MODEL_COLS} FROM models WHERE provider_id = ? ORDER BY model_id ASC LIMIT 1`)
      .get(row.id) as ModelRow | undefined;
    if (first) this.store.setSetting("default_model", `${row.id}|${first.model_id}`);
  }

  createProvider(input: {
    presetId?: string;
    name?: string;
    kind?: ProviderKind;
    baseUrl?: string;
    apiKey?: string;
    keyRequired?: boolean;
  }): ProviderInfo {
    const preset = input.presetId ? PROVIDER_PRESETS.find((p) => p.id === input.presetId) : undefined;
    if (input.presetId && !preset) throw new AppError(400, "Unknown provider preset.");
    const kind = input.kind ?? preset?.kind ?? "openai";
    if (!providerKinds.includes(kind)) throw new AppError(400, "Provider kind must be openai, anthropic or gemini.");
    const name = String(input.name ?? preset?.name ?? "Custom provider").trim().slice(0, 100) || "Provider";
    const baseUrl = validateBaseUrl(input.baseUrl !== undefined ? String(input.baseUrl) : preset?.baseUrl ?? "");
    const keyRequired = typeof input.keyRequired === "boolean" ? input.keyRequired : preset ? preset.keyRequired : true;
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey.length > 1000) throw new AppError(400, "The API key is too long.");
    const id = randomUUID();
    const now = nowMs();
    this.db
      .prepare(
        `INSERT INTO providers (id, slug, name, kind, base_url, enabled, key_required, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(id, input.presetId ?? "custom", name, kind, baseUrl, keyRequired ? 1 : 0, now, now);
    if (apiKey) this.vault.setSecret(`provider:${id}`, apiKey);
    const row = this.raw(id);
    this.ensureCurated(row);
    this.setDefaultIfMissing(row);
    this.events.publish("provider.created", { providerId: id });
    this.audit("provider.created", `Provider “${name}” added.`, { providerId: id, kind });
    return this.view(row);
  }

  updateProvider(
    id: string,
    patch: { name?: string; baseUrl?: string; enabled?: boolean; apiKey?: string; clearKey?: boolean; keyRequired?: boolean },
  ): ProviderInfo {
    const row = this.raw(id);
    const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 100) || row.name : row.name;
    const baseUrl = patch.baseUrl !== undefined ? validateBaseUrl(String(patch.baseUrl)) : row.base_url;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    const keyRequired = patch.keyRequired !== undefined ? (patch.keyRequired ? 1 : 0) : row.key_required;
    this.db
      .prepare(`UPDATE providers SET name = ?, base_url = ?, enabled = ?, key_required = ?, updated_at = ? WHERE id = ?`)
      .run(name, baseUrl, enabled, keyRequired, nowMs(), id);
    if (patch.clearKey === true) {
      this.vault.deleteSecret(`provider:${id}`);
      this.audit("provider.key_removed", `API key removed for provider “${name}”.`, { providerId: id });
    } else if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
      const key = patch.apiKey.trim();
      if (key.length > 1000) throw new AppError(400, "The API key is too long.");
      this.vault.setSecret(`provider:${id}`, key);
      this.audit("provider.key_set", `API key updated for provider “${name}”.`, { providerId: id });
    }
    this.ensureCurated(this.raw(id));
    this.events.publish("provider.updated", { providerId: id });
    return this.getProvider(id);
  }

  deleteProvider(id: string): void {
    const row = this.raw(id);
    this.db.prepare(`DELETE FROM provider_health WHERE provider_id = ?`).run(id);
    this.db.prepare(`DELETE FROM models WHERE provider_id = ?`).run(id);
    this.db.prepare(`DELETE FROM providers WHERE id = ?`).run(id);
    this.vault.deleteSecret(`provider:${id}`);
    const def = this.store.getSetting("default_model");
    if (def && def.startsWith(`${id}|`)) this.store.setSetting("default_model", "");
    try {
      this.db.prepare(`UPDATE routing_settings SET decision_model = NULL WHERE decision_model LIKE ?`).run(`${id}|%`);
    } catch {
      // routing table may not exist during early startup paths
    }
    // Clear thread overrides that pointed at this provider.
    try {
      const settings = this.db.prepare(`SELECT * FROM thread_model_settings`).all() as {
        thread_id: string;
        model: string | null;
        helper_model: string | null;
        fallback_models: string;
      }[];
      for (const s of settings) {
        const clean = (v: string | null) => (v && v.startsWith(`${id}|`) ? null : v);
        const fb = (JSON.parse(s.fallback_models || "[]") as string[]).filter((r) => !r.startsWith(`${id}|`));
        this.db
          .prepare(`UPDATE thread_model_settings SET model = ?, helper_model = ?, fallback_models = ? WHERE thread_id = ?`)
          .run(clean(s.model), clean(s.helper_model), JSON.stringify(fb), s.thread_id);
      }
    } catch {
      // ignore
    }
    this.events.publish("provider.deleted", { providerId: id });
    this.audit("provider.deleted", `Provider “${row.name}” removed.`, { providerId: id });
  }

  getApiKey(id: string): string {
    return this.vault.getSecret(`provider:${id}`) ?? "";
  }

  async validate(id: string): Promise<ProviderHealth> {
    const row = this.raw(id);
    const started = nowMs();
    let health: ProviderHealth;
    if (!row.base_url) {
      health = { status: "error", message: "Missing base URL. Add the provider base URL first.", latencyMs: null, checkedAt: nowMs() };
    } else {
      const key = this.getApiKey(id);
      if (row.key_required && !key) {
        health = { status: "error", message: "No API key is set for this provider.", latencyMs: null, checkedAt: nowMs() };
      } else {
        try {
          await listRemoteModels({ kind: row.kind, baseUrl: row.base_url }, key, 8000);
          health = { status: "healthy", message: "Connected.", latencyMs: nowMs() - started, checkedAt: nowMs() };
        } catch (err) {
          const latency = nowMs() - started;
          if (err instanceof HttpStatusError && (err.providerStatus === 401 || err.providerStatus === 403)) {
            health = { status: "auth_failed", message: "Auth failed. Check the API key.", latencyMs: latency, checkedAt: nowMs() };
          } else if (err instanceof HttpStatusError && err.providerStatus === 429) {
            health = { status: "rate_limited", message: "Rate limited. Try again shortly.", latencyMs: latency, checkedAt: nowMs() };
          } else if (err instanceof HttpStatusError) {
            health = { status: "error", message: cleanDetail(err.message), latencyMs: latency, checkedAt: nowMs() };
          } else {
            health = { status: "unreachable", message: "Unreachable. Check the base URL and connection.", latencyMs: latency, checkedAt: nowMs() };
          }
        }
      }
    }
    this.saveHealth(id, health);
    this.events.publish("provider.updated", { providerId: id });
    return health;
  }

  async refreshModels(id: string): Promise<ModelInfo[]> {
    const row = this.raw(id);
    if (!row.base_url) throw new AppError(400, "Missing base URL. Add the provider base URL first.");
    const key = this.getApiKey(id);
    if (row.key_required && !key) {
      this.saveHealth(id, { status: "error", message: "No API key is set for this provider.", latencyMs: null, checkedAt: nowMs() });
      throw new AppError(400, "No API key is set for this provider.");
    }
    const started = nowMs();
    let remote: RemoteModel[];
    try {
      remote = await listRemoteModels({ kind: row.kind, baseUrl: row.base_url }, key, 12_000);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not load models.";
      const status: ProviderHealth["status"] =
        err instanceof HttpStatusError && (err.providerStatus === 401 || err.providerStatus === 403)
          ? "auth_failed"
          : err instanceof HttpStatusError && err.providerStatus === 429
            ? "rate_limited"
            : err instanceof HttpStatusError
              ? "error"
              : "unreachable";
      this.saveHealth(id, { status, message: cleanDetail(message), latencyMs: nowMs() - started, checkedAt: nowMs() });
      this.events.publish("provider.updated", { providerId: id });
      throw new AppError(502, cleanDetail(message));
    }
    if (remote.length === 0) {
      this.saveHealth(id, { status: "healthy", message: "Connected, but the provider listed no models.", latencyMs: nowMs() - started, checkedAt: nowMs() });
      this.ensureCurated(row);
      return this.listModels({ providerId: id, requireTools: false });
    }
    const keep = new Set(remote.map((m) => m.id));
    const existing = this.db.prepare(`SELECT model_id FROM models WHERE provider_id = ?`).all(id) as { model_id: string }[];
    const now = nowMs();
    for (const rowM of existing) {
      if (!keep.has(rowM.model_id)) this.db.prepare(`DELETE FROM models WHERE provider_id = ? AND model_id = ?`).run(id, rowM.model_id);
    }
    for (const m of remote) this.upsertModel(id, m, "discovered", now);
    this.saveHealth(id, { status: "healthy", message: "Connected.", latencyMs: nowMs() - started, checkedAt: now });
    this.setDefaultIfMissing(this.raw(id));
    this.events.publish("provider.models_refreshed", { providerId: id, count: remote.length });
    return this.listModels({ providerId: id, requireTools: false });
  }

  listModels(opts: { requireTools?: boolean; providerId?: string; includeUnavailable?: boolean } = {}): ModelInfo[] {
    const requireTools = opts.requireTools === true;
    const rows = (
      opts.providerId
        ? this.db.prepare(`SELECT * FROM providers WHERE id = ?`).all(opts.providerId)
        : this.db.prepare(`SELECT * FROM providers ORDER BY created_at ASC`).all()
    ) as unknown as ProviderRow[];
    const defaultRef = this.store.getSetting("default_model") || null;
    const out: ModelInfo[] = [];
    for (const p of rows) {
      const health = this.healthRow(p.id);
      const secret = this.vault.secretMeta(`provider:${p.id}`);
      const models = this.db
        .prepare(`SELECT ${MODEL_COLS} FROM models WHERE provider_id = ? ORDER BY model_id ASC`)
        .all(p.id) as unknown as ModelRow[];
      for (const m of models) {
        const unavailableReason = this.availabilityReason(p, health, secret.configured, m, requireTools);
        const ref = `${p.id}|${m.model_id}`;
        out.push({
          id: m.id,
          providerId: p.id,
          providerName: p.name,
          providerKind: p.kind,
          modelId: m.model_id,
          displayName: m.display_name || m.model_id,
          contextWindow: m.context_window,
          maxOutput: m.max_output,
          supportsTools: m.supports_tools === null ? null : Boolean(m.supports_tools),
          supportsVision: m.supports_vision === null ? null : Boolean(m.supports_vision),
          supportsReasoning: m.supports_reasoning === null ? null : Boolean(m.supports_reasoning),
          supportsStreaming: Boolean(m.supports_streaming),
          inputPrice: m.input_price,
          outputPrice: m.output_price,
          source: m.source,
          lastChecked: m.last_checked,
          available: unavailableReason === null,
          unavailableReason,
          isDefault: defaultRef === ref,
        });
      }
    }
    return out;
  }

  private availabilityReason(
    p: ProviderRow,
    health: ProviderHealth | null,
    hasKey: boolean,
    m: ModelRow,
    requireTools: boolean,
  ): string | null {
    if (!p.enabled) return "Provider is disabled.";
    if (!p.base_url) return "Missing base URL.";
    if (p.key_required && !hasKey) return "No API key.";
    if (health) {
      if (health.status === "auth_failed") return "Auth failed. Check the API key.";
      if (health.status === "unreachable") return "Unreachable. Check the base URL and connection.";
      if (health.status === "rate_limited") return "Rate limited. Try again shortly.";
      if (health.status === "error") return health.message || "Provider check failed.";
    }
    if (requireTools && m.supports_tools === 0) return "No tool support.";
    if (m.context_window !== null && m.context_window < 4000) return "Context window too small.";
    return null;
  }

  resolveRef(ref: string): ResolvedModel | null {
    const text = String(ref ?? "").trim();
    if (!text) return null;
    const pipe = text.indexOf("|");
    let row: ModelRow | undefined;
    let p: ProviderRow | undefined;
    if (pipe > 0) {
      const providerId = text.slice(0, pipe);
      const modelId = text.slice(pipe + 1);
      p = this.db.prepare(`SELECT * FROM providers WHERE id = ?`).get(providerId) as ProviderRow | undefined;
      if (!p) return null;
      row = this.db.prepare(`SELECT ${MODEL_COLS} FROM models WHERE provider_id = ? AND model_id = ?`).get(providerId, modelId) as
        | ModelRow
        | undefined;
      if (!row) return null;
    } else {
      // Legacy plain model name: find any provider that owns it, prefer a usable one.
      const candidates = this.db
        .prepare(
          `SELECT m.id FROM models m JOIN providers p ON p.id = m.provider_id WHERE m.model_id = ? ORDER BY p.created_at ASC`,
        )
        .all(text) as { id: string }[];
      for (const c of candidates) {
        const m = this.db.prepare(`SELECT ${MODEL_COLS} FROM models WHERE id = ?`).get(c.id) as ModelRow | undefined;
        if (!m) continue;
        const prov = this.db.prepare(`SELECT * FROM providers WHERE id = ?`).get(m.provider_id) as ProviderRow | undefined;
        if (!prov) continue;
        const hasKey = this.vault.hasSecret(`provider:${prov.id}`);
        const health = this.healthRow(prov.id);
        if (prov.enabled && prov.base_url && (!prov.key_required || hasKey) && health?.status !== "auth_failed") {
          row = m;
          p = prov;
          break;
        }
      }
      if (!row || !p) {
        // Fall back to first row if one exists.
        const m = this.db.prepare(`SELECT ${MODEL_COLS} FROM models WHERE model_id = ? LIMIT 1`).get(text) as ModelRow | undefined;
        if (!m) return null;
        const prov = this.db.prepare(`SELECT * FROM providers WHERE id = ?`).get(m.provider_id) as ProviderRow | undefined;
        if (!prov) return null;
        row = m;
        p = prov;
      }
    }
    if (!p) {
      // Unknown plain model name: keep legacy behavior by using the bootstrap endpoint.
      const boot = (pipe > 0
        ? undefined
        : (this.db.prepare(`SELECT * FROM providers WHERE slug = 'bootstrap' LIMIT 1`).get() as ProviderRow | undefined)) ??
        this.db
          .prepare(`SELECT * FROM providers WHERE enabled = 1 AND base_url != '' AND key_required = 0 ORDER BY created_at ASC LIMIT 1`)
          .get() as ProviderRow | undefined;
      if (!boot) return null;
      const bootKey = this.getApiKey(boot.id);
      return {
        ref: `${boot.id}|${text}`,
        providerId: boot.id,
        providerName: boot.name,
        providerKind: boot.kind,
        baseUrl: boot.base_url,
        apiKey: bootKey,
        modelId: text,
        displayName: text,
        contextWindow: null,
        maxOutput: null,
        supportsTools: null,
        supportsVision: null,
        supportsReasoning: null,
        inputPrice: null,
        outputPrice: null,
      };
    }
    if (!p.enabled) return null;
    const apiKey = this.getApiKey(p.id);
    if (p.key_required && !apiKey) return null;
    if (!p.base_url) return null;
    return {
      ref: `${p.id}|${row.model_id}`,
      providerId: p.id,
      providerName: p.name,
      providerKind: p.kind,
      baseUrl: p.base_url,
      apiKey,
      modelId: row.model_id,
      displayName: row.display_name || row.model_id,
      contextWindow: row.context_window,
      maxOutput: row.max_output,
      supportsTools: row.supports_tools === null ? null : Boolean(row.supports_tools),
      supportsVision: row.supports_vision === null ? null : Boolean(row.supports_vision),
      supportsReasoning: row.supports_reasoning === null ? null : Boolean(row.supports_reasoning),
      inputPrice: row.input_price,
      outputPrice: row.output_price,
    };
  }

  /** Keep the bootstrap provider in sync when the legacy /api/model-config endpoint is used. */
  applyLegacyConfig(cfg: { baseUrl: string; apiKey: string; model: string }): void {
    if (!cfg.baseUrl || !cfg.model) return;
    let row = this.db.prepare(`SELECT * FROM providers WHERE slug = 'bootstrap' LIMIT 1`).get() as ProviderRow | undefined;
    const now = nowMs();
    if (!row) {
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO providers (id, slug, name, kind, base_url, enabled, key_required, created_at, updated_at)
           VALUES (?, 'bootstrap', 'Configured endpoint', 'openai', ?, 1, 0, ?, ?)`,
        )
        .run(id, cfg.baseUrl, now, now);
      row = this.raw(id);
    } else {
      this.db.prepare(`UPDATE providers SET base_url = ?, updated_at = ? WHERE id = ?`).run(cfg.baseUrl, now, row.id);
    }
    if (cfg.apiKey) this.vault.setSecret(`provider:${row.id}`, cfg.apiKey);
    else this.vault.deleteSecret(`provider:${row.id}`);
    this.upsertModel(row.id, { id: cfg.model, displayName: cfg.model, supportsTools: true }, "curated", now);
    this.store.setSetting("default_model", `${row.id}|${cfg.model}`);
  }

  /** Create a provider row for OPENCREW_MODEL_* env vars or a legacy saved model_config. */
  ensureBootstrap(env: { baseUrl?: string; apiKey?: string; model?: string }): ProviderRow | null {
    const providers = this.db.prepare(`SELECT COUNT(*) AS c FROM providers`).get() as { c: number };
    if (providers.c > 0) return null;
    let baseUrl = env.baseUrl ?? "";
    let apiKey = env.apiKey ?? "";
    let model = env.model ?? "";
    if ((!baseUrl || !model) && this.store.getSetting("model_config")) {
      try {
        const saved = JSON.parse(this.store.getSetting("model_config") ?? "{}") as { baseUrl?: string; apiKey?: string; model?: string };
        baseUrl = baseUrl || saved.baseUrl || "";
        apiKey = apiKey || saved.apiKey || "";
        model = model || saved.model || "";
      } catch {
        // ignore broken legacy setting
      }
    }
    if (!baseUrl || !model) return null;
    let cleanUrl = baseUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(cleanUrl)) return null;
    const id = randomUUID();
    const now = nowMs();
    this.db
      .prepare(
        `INSERT INTO providers (id, slug, name, kind, base_url, enabled, key_required, created_at, updated_at)
         VALUES (?, 'bootstrap', 'Configured endpoint', 'openai', ?, 1, 0, ?, ?)`,
      )
      .run(id, cleanUrl, now, now);
    if (apiKey) this.vault.setSecret(`provider:${id}`, apiKey);
    this.upsertModel(
      id,
      { id: model, displayName: model, supportsTools: true, contextWindow: null, maxOutput: null },
      "curated",
      now,
    );
    this.store.setSetting("default_model", `${id}|${model}`);
    return this.raw(id);
  }
}
