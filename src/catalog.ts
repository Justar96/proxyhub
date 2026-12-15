import * as vscode from "vscode";
import { TokenLimitRule, findTokenLimits } from "./limits";

export interface ServiceTier {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
}

/** Model info plus the extra metadata ProxyHub keeps for request building. */
export interface ProxyHubModel extends vscode.LanguageModelChatInformation {
    /** True when the entry came from CLIProxyAPI's rich catalog (the server speaks the Codex Responses API). */
    readonly fromCatalog: boolean;
    /** Reasoning efforts advertised by CLIProxyAPI (e.g. "low", "medium", "high"); empty if unknown. */
    readonly reasoningEfforts: readonly string[];
    /** Catalog default effort, if any. */
    readonly defaultEffort?: string;
    /** Faster service tiers (e.g. `priority`); empty when the model has none. */
    readonly serviceTiers: readonly ServiceTier[];
    /** `text.verbosity` to send for models that support it. */
    readonly verbosity?: string;
}

/**
 * Entry of CLIProxyAPI's rich model catalog, returned by `GET /v1/models?client_version=...`
 * (Codex client catalog format, synthesized for every provider CLIProxyAPI routes to).
 */
export interface CatalogModel {
    slug?: string;
    id?: string;
    display_name?: string;
    name?: string;
    description?: string;
    context_window?: number;
    max_context_window?: number;
    max_tokens?: number;
    max_output_tokens?: number;
    max_completion_tokens?: number;
    input_modalities?: string[];
    supported_reasoning_levels?: Array<{ effort?: string; description?: string } | string>;
    default_reasoning_level?: string;
    service_tiers?: Array<{ id?: string; name?: string; description?: string } | string>;
    supports_decisions?: boolean;
    support_verbosity?: boolean;
    default_verbosity?: string;
    visibility?: string;
    owned_by?: string;
}

export interface ModelsResponse {
    models?: CatalogModel[];
    data?: CatalogModel[];
}

/** Query value sent so CLIProxyAPI returns its rich catalog. Any non-version string keeps modern reasoning levels. */
export const CATALOG_CLIENT_VERSION = "proxyhub";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT = 16_384;

function positive(...values: Array<number | undefined>): number | undefined {
    return values.find((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
}

// Fallback inference by model name, used only when the server does not return catalog metadata.
export function inferCapabilities(modelId: string): { imageInput: boolean; toolCalling: boolean } {
    const id = modelId.toLowerCase();
    const imageInput = /vision|image|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude-(3|4|5|opus|sonnet|haiku|fable)|grok-4|kimi-k3/.test(id);
    const toolCalling = !id.includes("o1-mini") && !id.includes("deepseek-r1");
    return { imageInput, toolCalling };
}

export function inferFamily(modelId: string): string {
    const id = modelId.toLowerCase();
    const families: Array<[RegExp, string]> = [
        [/^gemini/, "gemini"],
        [/^(gpt|o1|o3|o4|codex)/, "gpt"],
        [/^claude/, "claude"],
        [/^deepseek/, "deepseek"],
        [/^kimi/, "kimi"],
        [/^glm/, "glm"],
        [/^grok/, "grok"],
        [/^qwen/, "qwen"],
        [/^muse/, "muse"],
    ];
    return families.find(([re]) => re.test(id))?.[1] ?? "unknown";
}

export function inferTokenLimits(modelId: string): { contextWindow: number; maxOutput: number } {
    const id = modelId.toLowerCase();
    if (/gemini-(2\.5|3|4)/.test(id)) {
        return { contextWindow: 1_048_576, maxOutput: 65_536 };
    }
    if (/claude-(opus|sonnet|fable)-[45]|claude-(sonnet|opus)/.test(id)) {
        return { contextWindow: 200_000, maxOutput: 32_000 };
    }
    if (id.includes("claude")) {
        return { contextWindow: 200_000, maxOutput: 8_192 };
    }
    if (/gpt-[56]|^o[34]|codex/.test(id)) {
        return { contextWindow: 400_000, maxOutput: 128_000 };
    }
    if (id.includes("gpt-4o")) {
        return { contextWindow: 128_000, maxOutput: 16_384 };
    }
    if (id.includes("deepseek")) {
        return { contextWindow: 64_000, maxOutput: 8_192 };
    }
    return { contextWindow: DEFAULT_CONTEXT_WINDOW, maxOutput: DEFAULT_MAX_OUTPUT };
}

function reasoningLevels(model: CatalogModel): Array<{ effort: string; description?: string }> {
    const out: Array<{ effort: string; description?: string }> = [];
    for (const entry of model.supported_reasoning_levels ?? []) {
        const effort = (typeof entry === "string" ? entry : entry?.effort ?? "").trim().toLowerCase();
        if (effort && !out.some((l) => l.effort === effort)) {
            out.push({ effort, description: typeof entry === "string" ? undefined : entry?.description });
        }
    }
    return out;
}

function serviceTiers(model: CatalogModel): ServiceTier[] {
    // Same rule as pi-cliproxyapi-provider: Decisions models never get faster tiers.
    if (model.supports_decisions === true || !Array.isArray(model.service_tiers)) {
        return [];
    }
    const out: ServiceTier[] = [];
    for (const entry of model.service_tiers) {
        const id = (typeof entry === "string" ? entry : entry?.id ?? "").trim();
        if (id && !out.some((t) => t.id === id)) {
            out.push({ id, name: (typeof entry === "string" ? undefined : entry?.name) || id, description: typeof entry === "string" ? undefined : entry?.description });
        }
    }
    return out;
}

const EFFORT_LABELS: Record<string, string> = {
    none: "None",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra High",
    max: "Max",
    ultra: "Ultra",
    persistent: "Persistent",
};

/** Per-model options shown in the model picker (reasoning effort and speed). */
function buildConfigurationSchema(levels: Array<{ effort: string; description?: string }>, defaultEffort: string | undefined, tiers: ServiceTier[]): vscode.LanguageModelConfigurationSchema | undefined {
    const properties: Record<string, Record<string, unknown>> = {};
    if (levels.length > 0) {
        properties.reasoningEffort = {
            type: "string",
            title: vscode.l10n.t("Effort Level"),
            enum: levels.map((l) => l.effort),
            enumItemLabels: levels.map((l) => EFFORT_LABELS[l.effort] ?? l.effort.charAt(0).toUpperCase() + l.effort.slice(1)),
            enumDescriptions: levels.map((l) => l.description ?? ""),
            ...(defaultEffort ? { default: defaultEffort } : {}),
            group: "navigation",
        };
    }
    if (tiers.length > 0) {
        properties.serviceTier = {
            type: "string",
            title: vscode.l10n.t("Speed"),
            enum: ["default", ...tiers.map((t) => t.id)],
            enumItemLabels: [vscode.l10n.t("Standard"), ...tiers.map((t) => t.name)],
            enumDescriptions: [vscode.l10n.t("Use the proxyhub.speed setting"), ...tiers.map((t) => t.description ?? "")],
            default: "default",
            group: "navigation",
        };
    }
    return Object.keys(properties).length > 0 ? { properties } : undefined;
}

/** Maps one `/v1/models` entry (rich catalog or plain OpenAI list) to VS Code model info. Returns undefined for hidden models. */
export interface ModelInfoOptions {
    /** `proxyhub.customTokenLimits` rules. */
    limitRules?: readonly TokenLimitRule[];
    /** `proxyhub.reasoningEffort`: becomes the picker default when the model supports it. */
    preferredEffort?: string;
}

export function toModelInfo(model: CatalogModel, serverLabel: string, opts: ModelInfoOptions = {}, fromCatalog = true): ProxyHubModel | undefined {
    const id = (model.slug ?? model.id ?? "").trim();
    if (!id) {
        return undefined;
    }
    if (String(model.visibility ?? "").toLowerCase() === "hide") {
        return undefined;
    }

    const inferred = inferTokenLimits(id);
    const contextWindow = positive(model.context_window, model.max_context_window) ?? inferred.contextWindow;
    let maxOutput = positive(model.max_tokens, model.max_output_tokens, model.max_completion_tokens) ?? inferred.maxOutput;
    // Leave at least half of the window for input when the catalog's output limit is very large.
    maxOutput = Math.min(maxOutput, Math.floor(contextWindow / 2));
    let maxInput = contextWindow - maxOutput;

    // User overrides from `proxyhub.customTokenLimits` win over catalog and inferred values.
    const custom = findTokenLimits(opts.limitRules, id, model.owned_by);
    if (custom?.maxOutputTokens) {
        maxOutput = custom.maxOutputTokens;
        if (!custom.maxInputTokens) {
            maxInput = Math.max(1, contextWindow - maxOutput);
        }
    }
    if (custom?.maxInputTokens) {
        maxInput = custom.maxInputTokens;
    }

    const modalities = model.input_modalities?.map((m) => String(m).toLowerCase());
    const imageInput = modalities ? modalities.includes("image") : inferCapabilities(id).imageInput;
    const levels = reasoningLevels(model);
    const efforts = levels.map((l) => l.effort);
    const defaultLevel = model.default_reasoning_level?.trim().toLowerCase();
    const defaultEffort = defaultLevel && efforts.includes(defaultLevel) ? defaultLevel : undefined;
    const tiers = serviceTiers(model);
    // VS Code sends the schema default when the user has not picked a level, so the setting must live there.
    const pickerDefault = opts.preferredEffort && efforts.includes(opts.preferredEffort) ? opts.preferredEffort : defaultEffort;
    const configurationSchema = buildConfigurationSchema(levels, pickerDefault, tiers);
    const name = (model.display_name ?? model.name ?? id).trim() || id;

    return {
        id,
        name,
        family: inferFamily(id),
        version: "1.0.0",
        maxInputTokens: maxInput,
        maxOutputTokens: maxOutput,
        tooltip: model.description?.trim() || `${id} via ${serverLabel}`,
        detail: "ProxyHub",
        capabilities: {
            imageInput,
            toolCalling: inferCapabilities(id).toolCalling,
        },
        ...(configurationSchema ? { configurationSchema } : {}),
        fromCatalog,
        reasoningEfforts: efforts,
        defaultEffort,
        serviceTiers: tiers,
        verbosity: model.support_verbosity && model.default_verbosity ? model.default_verbosity : undefined,
    };
}

/** Raw `/v1/models` entries. `fromCatalog` is true for CLIProxyAPI's `{ models: [...] }` catalog shape. */
export function extractCatalogEntries(resp: unknown): { entries: CatalogModel[]; fromCatalog: boolean } {
    const body = (resp ?? {}) as ModelsResponse;
    if (Array.isArray(body.models)) {
        return { entries: body.models, fromCatalog: true };
    }
    return { entries: Array.isArray(body.data) ? body.data : [], fromCatalog: false };
}

export function toModelInfos(entries: readonly CatalogModel[], fromCatalog: boolean, serverLabel: string, opts: ModelInfoOptions = {}): ProxyHubModel[] {
    const seen = new Set<string>();
    const result: ProxyHubModel[] = [];
    for (const entry of entries) {
        const info = toModelInfo(entry, serverLabel, opts, fromCatalog);
        if (info && !seen.has(info.id)) {
            seen.add(info.id);
            result.push(info);
        }
    }
    return result;
}

export function parseModelsResponse(resp: unknown, serverLabel: string, limitRules?: readonly TokenLimitRule[], preferredEffort?: string): ProxyHubModel[] {
    const { entries, fromCatalog } = extractCatalogEntries(resp);
    return toModelInfos(entries, fromCatalog, serverLabel, { limitRules, preferredEffort });
}
