import * as vscode from "vscode";
import { ModelCache, ModelCacheStore, REFRESH_INTERVAL_MS, mergeCatalog, sameModels } from "./cache";
import { CATALOG_CLIENT_VERSION, ProxyHubModel, extractCatalogEntries, toModelInfos } from "./catalog";
import { convertMessages, convertTools, estimateTokens } from "./convert";
import { TokenLimitRule } from "./limits";
import { RESPONSES_PATH, ResponsesStreamParser, convertResponsesTools, convertToResponsesInput, promptCacheKey } from "./responses";
import { ApiKeyStore } from "./secrets";
import { ChatCompletionStreamParser, StreamCallbacks } from "./stream";

/** modelOptions keys forwarded to Chat Completions as-is. Anything else is dropped to avoid upstream 400s. */
const FORWARDED_MODEL_OPTIONS = ["temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort", "stop", "seed"];

/** `proxyhub.speed` values mapped to Codex service tiers, as pi-cliproxyapi-provider's /fast and /ultrafast do. */
const SPEED_TIERS: Record<string, string | undefined> = { standard: undefined, fast: "priority", ultrafast: "ultrafast" };

export type ApiMode = "auto" | "responses" | "chatCompletions";

function getConfig() {
    const cfg = vscode.workspace.getConfiguration("proxyhub");
    const serverUrl = (cfg.get<string>("serverUrl") || "http://localhost:8317").trim().replace(/\/+$/, "").replace(/\/(v1|backend-api)$/, "");
    const timeoutMs = (cfg.get<number>("requestTimeout") || 120) * 1000;
    const reasoningEffort = (cfg.get<string>("reasoningEffort") || "").trim().toLowerCase();
    const tokenLimits = cfg.get<TokenLimitRule[]>("customTokenLimits") ?? [];
    const api = (cfg.get<string>("api") || "auto") as ApiMode;
    const speed = (cfg.get<string>("speed") || "standard").trim().toLowerCase();
    return { serverUrl, timeoutMs, reasoningEffort, tokenLimits, api, speed };
}

function buildHeaders(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) {
        headers["Authorization"] = `Bearer ${apiKey}`;
    }
    return headers;
}

/**
 * Wraps fetch with an inactivity timeout: the timer restarts every time `touch()` is called,
 * so long streaming responses are not cut off as long as data keeps arriving.
 */
function idleAbort(timeoutMs: number, token?: vscode.CancellationToken) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const touch = () => {
        if (timer) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
    };
    const sub = token?.onCancellationRequested(() => controller.abort());
    touch();
    return {
        signal: controller.signal,
        touch,
        get timedOut() {
            return timedOut;
        },
        dispose() {
            if (timer) {
                clearTimeout(timer);
            }
            sub?.dispose();
        },
    };
}

export class ProxyHubProvider implements vscode.LanguageModelChatProvider<ProxyHubModel> {
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;

    private backgroundRefresh: Promise<void> | undefined;
    private lastRefreshAt = 0;

    constructor(
        private readonly log: vscode.LogOutputChannel,
        private readonly keys: ApiKeyStore,
        private readonly cache: ModelCacheStore,
    ) {}

    dispose() {
        this._onDidChange.dispose();
    }

    /** Ask VS Code to re-query the model list (e.g. after a settings change). */
    refresh() {
        this._onDidChange.fire();
    }

    /** Fetches the catalog now, updates the cache, and notifies VS Code. Throws on failure. */
    async forceRefresh(token?: vscode.CancellationToken): Promise<number> {
        const cache = await this.fetchAndCache(token);
        this._onDidChange.fire();
        return cache.entries.filter((e) => e.staleSince === undefined).length;
    }

    private async fetchAndCache(token?: vscode.CancellationToken): Promise<ModelCache> {
        const { serverUrl, timeoutMs } = getConfig();
        const abort = idleAbort(timeoutMs, token);
        try {
            const url = `${serverUrl}/v1/models?client_version=${encodeURIComponent(CATALOG_CLIENT_VERSION)}`;
            const res = await fetch(url, { headers: buildHeaders(await this.keys.get()), signal: abort.signal });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
            }
            const { entries, fromCatalog } = extractCatalogEntries(await res.json());
            const previous = this.cache.load(serverUrl);
            const merged = mergeCatalog(previous, serverUrl, entries, fromCatalog);
            const stale = merged.entries.filter((e) => e.staleSince !== undefined).length;
            await this.cache.save(merged);
            this.lastRefreshAt = Date.now();
            this.log.info(`Loaded ${entries.length} models from ${serverUrl}${fromCatalog ? " (CLIProxyAPI catalog)" : ""}${stale ? `, keeping ${stale} recently missing` : ""}`);
            if (previous && !sameModels(previous, merged)) {
                this._onDidChange.fire();
            }
            return merged;
        } catch (err) {
            throw abort.timedOut ? new Error("Request timed out") : err;
        } finally {
            abort.dispose();
        }
    }

    private startBackgroundRefresh(): void {
        if (this.backgroundRefresh || Date.now() - this.lastRefreshAt < REFRESH_INTERVAL_MS) {
            return;
        }
        this.backgroundRefresh = this.fetchAndCache()
            .then(() => undefined)
            .catch((err) => {
                // Keep serving the cache; retry on a later query after the interval.
                this.lastRefreshAt = Date.now();
                this.log.warn(`Background model refresh failed, using cached list: ${(err as Error).message}`);
            })
            .finally(() => {
                this.backgroundRefresh = undefined;
            });
    }

    /** Fetches the model list once and reports the result; used by the manage command. */
    async testConnection(): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
        try {
            return { ok: true, count: await this.forceRefresh() };
        } catch (err) {
            return { ok: false, error: (err as Error).message };
        }
    }

    async provideLanguageModelChatInformation(options: { silent: boolean }, token: vscode.CancellationToken): Promise<ProxyHubModel[]> {
        const { serverUrl, tokenLimits, reasoningEffort } = getConfig();
        if (!serverUrl) {
            return [];
        }

        let cache = this.cache.load(serverUrl);
        if (cache) {
            // Serve the cached catalog immediately; refresh it in the background.
            this.startBackgroundRefresh();
        } else {
            try {
                cache = await this.fetchAndCache(token);
            } catch (err) {
                const message = (err as Error).message;
                this.log.error(`Failed to load models from ${serverUrl}: ${message}`);
                if (!options.silent) {
                    vscode.window.showErrorMessage(vscode.l10n.t("ProxyHub: cannot reach {0}. Check the server URL and API key.\n{1}", serverUrl, message));
                }
                return [];
            }
        }
        return toModelInfos(
            cache.entries.map((e) => e.model),
            cache.fromCatalog,
            serverUrl,
            { limitRules: tokenLimits, preferredEffort: reasoningEffort },
        );
    }

    /** Which wire protocol to use for a model. */
    resolveApi(model: ProxyHubModel): "responses" | "chatCompletions" {
        const { api } = getConfig();
        if (api === "responses" || api === "chatCompletions") {
            return api;
        }
        return model.fromCatalog ? "responses" : "chatCompletions";
    }

    /**
     * Reasoning effort: the model picker value (VS Code fills in the schema default, which is the
     * `proxyhub.reasoningEffort` setting or the catalog default), else the setting on older VS Code.
     */
    resolveEffort(model: ProxyHubModel, options: vscode.ProvideLanguageModelChatResponseOptions): string | undefined {
        const picked = options.modelConfiguration?.reasoningEffort;
        if (typeof picked === "string" && model.reasoningEfforts.includes(picked)) {
            return picked;
        }
        const { reasoningEffort } = getConfig();
        return reasoningEffort && model.reasoningEfforts.includes(reasoningEffort) ? reasoningEffort : undefined;
    }

    /** Service tier: model picker choice, then `proxyhub.speed`; only for models whose catalog lists service tiers. */
    resolveServiceTier(model: ProxyHubModel, options: vscode.ProvideLanguageModelChatResponseOptions): string | undefined {
        if (model.serviceTiers.length === 0) {
            return undefined;
        }
        const picked = options.modelConfiguration?.serviceTier;
        if (typeof picked === "string" && picked !== "default" && model.serviceTiers.some((t) => t.id === picked)) {
            return picked;
        }
        return SPEED_TIERS[getConfig().speed];
    }

    /** Builds the Chat Completions request body. */
    buildChatCompletionsBody(model: ProxyHubModel, messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions): Record<string, unknown> {
        const body: Record<string, unknown> = {
            model: model.id,
            messages: convertMessages(messages),
            stream: true,
            stream_options: { include_usage: true },
            ...convertTools(options),
        };
        const effort = this.resolveEffort(model, options);
        if (effort) {
            body.reasoning_effort = effort;
        }
        for (const key of FORWARDED_MODEL_OPTIONS) {
            const value = options.modelOptions?.[key];
            if (value !== undefined) {
                body[key] = value;
            }
        }
        return body;
    }

    /** Builds the Codex Responses request body, matching pi-cliproxyapi-provider's shape. */
    buildResponsesBody(model: ProxyHubModel, messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions): Record<string, unknown> {
        const input = convertToResponsesInput(messages, model.id);
        const body: Record<string, unknown> = {
            model: model.id,
            store: false,
            stream: true,
            input,
            include: ["reasoning.encrypted_content"],
            prompt_cache_key: promptCacheKey(model.id, input),
            ...convertResponsesTools(options),
        };
        if (model.verbosity) {
            body.text = { verbosity: model.verbosity };
        }
        const effort = this.resolveEffort(model, options);
        if (effort) {
            body.reasoning = { effort, summary: "auto" };
        }
        const tier = this.resolveServiceTier(model, options);
        if (tier) {
            body.service_tier = tier;
        }
        const maxTokens = options.modelOptions?.max_tokens ?? options.modelOptions?.max_output_tokens;
        if (typeof maxTokens === "number") {
            body.max_output_tokens = maxTokens;
        }
        if (typeof options.modelOptions?.temperature === "number") {
            body.temperature = options.modelOptions.temperature;
        }
        return body;
    }

    async provideLanguageModelChatResponse(
        model: ProxyHubModel,
        messages: readonly vscode.LanguageModelChatRequestMessage[],
        options: vscode.ProvideLanguageModelChatResponseOptions,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        token: vscode.CancellationToken,
    ): Promise<void> {
        const { serverUrl, timeoutMs } = getConfig();
        const apiKey = await this.keys.get();
        const api = this.resolveApi(model);

        const callbacks: StreamCallbacks = {
            report: (part) => progress.report(part),
            onUsage: (usage) => this.log.debug(`usage ${model.id}: ${JSON.stringify(usage)}`),
            onToolCall: (name, args) => this.log.trace(`tool call ${name}(${args})`),
            onWarning: (message) => this.log.warn(message),
        };

        let url: string;
        let body: Record<string, unknown>;
        let headers: Record<string, string> = { ...buildHeaders(apiKey), Accept: "text/event-stream" };
        let parser: { push(chunk: string): void; end(): void };
        if (api === "responses") {
            url = `${serverUrl}${RESPONSES_PATH}`;
            body = this.buildResponsesBody(model, messages, options);
            const session = String(body.prompt_cache_key);
            headers = { ...headers, "OpenAI-Beta": "responses=experimental", "session-id": session, "x-client-request-id": session };
            parser = new ResponsesStreamParser(model.id, callbacks);
        } else {
            url = `${serverUrl}/v1/chat/completions`;
            body = this.buildChatCompletionsBody(model, messages, options);
            parser = new ChatCompletionStreamParser(callbacks);
        }
        const effortLog = (body.reasoning as { effort?: string } | undefined)?.effort ?? body.reasoning_effort ?? "-";
        this.log.debug(`POST ${url} model=${model.id} tools=${options.tools?.length ?? 0} effort=${effortLog} tier=${body.service_tier ?? "-"}`);

        const abort = idleAbort(timeoutMs, token);
        try {
            const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal });
            if (!res.ok || !res.body) {
                const text = await res.text().catch(() => "");
                throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
            }
            const decoder = new TextDecoder();
            for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                abort.touch();
                parser.push(decoder.decode(chunk, { stream: true }));
            }
            parser.push(decoder.decode());
            parser.end();
        } catch (err) {
            if (token.isCancellationRequested) {
                return;
            }
            const message = abort.timedOut ? `Request timed out after ${timeoutMs / 1000}s without data` : (err as Error).message;
            this.log.error(`Chat request to ${model.id} failed: ${message}`);
            throw new Error(`ProxyHub: ${message}`);
        } finally {
            abort.dispose();
        }
    }

    async provideTokenCount(_model: ProxyHubModel, text: string | vscode.LanguageModelChatRequestMessage, _token: vscode.CancellationToken): Promise<number> {
        return estimateTokens(text);
    }
}
