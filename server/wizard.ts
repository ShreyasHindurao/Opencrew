import type { WizardOptions, WizardResult } from "../shared/types.ts";
import { AppError } from "./store.ts";
import { ModelNotConfiguredError } from "./model.ts";
import type { ModelGateway } from "./gateway.ts";
import type { ProviderRegistry } from "./providers.ts";
import { BUILTIN_TOOLS, TOOL_GROUPS } from "./broker.ts";
import type { Logger } from "./logger.ts";

const COLORS = ["blue", "green", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"];
const TOOL_NAMES = new Set(BUILTIN_TOOLS.map((t) => t.name));
const GROUP_IDS = new Set(TOOL_GROUPS.map((g) => g.id));

function cleanText(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/** Parse the model's JSON answer through a strict schema. Returns null when unusable. */
export function validateWizardOptions(raw: unknown, providers: ProviderRegistry): WizardOptions | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const name = cleanText(obj.name, 60);
  const role = cleanText(obj.role, 80);
  const title = cleanText(obj.title, 80);
  const personality = cleanText(obj.personality, 500);
  const soul = cleanText(obj.soul, 4000);
  const starterInstructions = cleanText(obj.starterInstructions ?? obj.starter_instructions, 1500);
  if (!name || !role || !soul) return null;
  const rawTools = Array.isArray(obj.tools) ? obj.tools.map((t) => String(t)) : [];
  const tools = [...new Set(rawTools.filter((t) => TOOL_NAMES.has(t)))].slice(0, 40);
  const rawGroups = Array.isArray(obj.toolGroups)
    ? obj.toolGroups.map((t) => String(t))
    : Array.isArray(obj.tool_groups)
      ? obj.tool_groups.map((t) => String(t))
      : [];
  let toolGroups = [...new Set(rawGroups.filter((g) => GROUP_IDS.has(g)))];
  if (toolGroups.length === 0 && tools.length > 0) {
    const map = new Map(BUILTIN_TOOLS.map((t) => [t.name, t.group]));
    toolGroups = [...new Set(tools.map((t) => map.get(t)).filter((g): g is string => Boolean(g)))];
  }
  const rawModel = cleanText(obj.model, 200);
  const resolved = rawModel ? providers.resolveRef(rawModel) : null;
  const avatarColor = cleanText(obj.avatarColor, 20);
  return {
    name,
    role,
    title,
    personality,
    soul,
    starterInstructions,
    model: resolved ? resolved.ref : null,
    tools,
    toolGroups,
    avatarColor: COLORS.includes(avatarColor) ? avatarColor : "blue",
  };
}

/** Extract the first JSON object from model text (tolerates code fences and short preambles). */
export function extractJsonObject(text: string): unknown | null {
  const cleaned = String(text ?? "")
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  const tryParse = (s: string): unknown | null => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct;
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = tryParse(cleaned.slice(start, end + 1));
    if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) return sliced;
  }
  return null;
}

/**
 * Setup wizard helper. Calls the configured model and returns editable choices.
 * It never creates a bot or changes stored data.
 */
export async function generateSetupOptions(
  input: { role?: string; description?: string; workspaceContext?: string },
  deps: { gateway: ModelGateway; providers: ProviderRegistry; logger: Logger },
): Promise<WizardResult> {
  const role = cleanText(input.role, 500);
  const description = cleanText(input.description, 2000);
  if (!role && !description) throw new AppError(400, "Describe the bot role or goal first.");
  const toolList = BUILTIN_TOOLS.filter((t) => t.group !== "bridge")
    .map((t) => `${t.name} (${t.group}, ${t.risk})`)
    .join(", ");
  const system =
    `You design setup choices for a new OpenCrew bot. Return ONLY one JSON object with this exact schema:\n` +
    `{"name":"short first name","role":"job title","title":"one line title","personality":"how the bot sounds",` +
    `"soul":"the bot's standing instructions, plain text, 3 to 8 short lines","starterInstructions":"what to do on the first message",` +
    `"model":"one model ref from the catalog or empty","tools":["tool_name"],"toolGroups":["group_id"],"avatarColor":"blue"}\n` +
    `Rules: name must be original (do not use third-party assistant names). Use only tool names from this list: ${toolList}. ` +
    `Allowed tool groups: ${TOOL_GROUPS.map((g) => g.id).join(", ")}. Allowed avatarColor values: ${COLORS.join(", ")}. ` +
    `Prefer read tools and ask-first approvals. Do not include secret values. Keep all text short.`;
  const models = deps.providers
    .listModels({ requireTools: true })
    .filter((m) => m.available)
    .slice(0, 12)
    .map((m) => `${m.providerId}|${m.modelId} (${m.providerName} / ${m.displayName})`)
    .join("; ");
  const user =
    `Role: ${role || "(not given)"}\nGoal: ${description || "(not given)"}\n` +
    `${input.workspaceContext ? `Workspace context: ${cleanText(input.workspaceContext, 1000)}\n` : ""}` +
    `Available model refs: ${models || "none listed"}`;
  let text = "";
  let usedModel = "";
  try {
    const out = await deps.gateway.callText({
      system,
      user,
      signal: new AbortController().signal,
      purpose: "wizard",
      helper: false,
    });
    text = out.text;
    usedModel = out.model.ref;
  } catch (err) {
    if (err instanceof ModelNotConfiguredError) {
      throw new AppError(
        400,
        "The setup wizard needs a working model. Open Settings → Providers to add a provider and API key, choose a default model, then try again.",
      );
    }
    throw err;
  }
  const parsed = extractJsonObject(text);
  const options = validateWizardOptions(parsed, deps.providers);
  if (!options) {
    throw new AppError(502, "The model did not return valid setup choices. Try again, or edit the text in the form after a new try.");
  }
  deps.logger.info("Wizard choices generated", { model: usedModel, tools: options.tools.length });
  return {
    options,
    model: usedModel,
    warning: options.model ? null : "No model was picked from the catalog. Choose a model before you create the bot.",
  };
}
