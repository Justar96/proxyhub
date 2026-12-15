import * as vscode from "vscode";
import { CATALOG_CLIENT_VERSION, ProxyHubModel, parseModelsResponse } from "./catalog";
import { convertMessages, convertTools, estimateTokens } from "./convert";
import { TokenLimitRule } from "./limits";
import { ApiKeyStore } from "./secrets";
import { ChatCompletionStreamParser } from "./stream";

/** modelOptions keys forwarded to the server as-is. Anything else is dropped to avoid upstream 400s. */
const FORWARDED_MODEL_OPTIONS = ["temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort", "stop", "seed"];

function getConfig() {
    const cfg = vscode.workspace.getConfiguration("proxyhub");
    const serverUrl = (cfg.get<string>("serverUrl") || "http://localhost:8317").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
    const timeoutMs = (cfg.get<number>("requestTimeout") || 120) * 1000;
    const reasoningEffort = (cfg.get<string>("reasoningEffort") || "").trim().toLowerCase();
    const tokenLimits = cfg.get<TokenLimitRule[]>("customTokenLimits") ?? [];
    return { serverUrl, timeoutMs, reasoningEffort, tokenLimits };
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

    constructor(
        private readonly log: vscode.LogOutputChannel,
        private readonly keys: ApiKeyStore,
    ) {}

    dispose() {
        this._onDidChange.dispose();
    }

    /** Ask VS Code to re-query the model list. */
    refresh() {
        this._onDidChange.fire();
    }

    private async fetchModels(token?: vscode.CancellationToken): Promise<ProxyHubModel[]> {
        const { serverUrl, timeoutMs, tokenLimits } = getConfig();
        const abort = idleAbort(timeoutMs, token);
        try {
            const url = `${serverUrl}/v1/models?client_version=${encodeURIComponent(CATALOG_CLIENT_VERSION)}`;
            const res = await fetch(url, { headers: buildHeaders(await this.keys.get()), signal: abort.signal });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
            }
            return parseModelsResponse(await res.json(), serverUrl, tokenLimits);
        } catch (err) {
            throw abort.timedOut ? new Error("Request timed out") : err;
        } finally {
            abort.dispose();
        }
    }

    /** Fetches the model list once and reports the result; used by the manage command. */
    async testConnection(): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
        try {
            return { ok: true, count: (await this.fetchModels()).length };
        } catch (err) {
            return { ok: false, error: (err as Error).message };
        }
    }

    async provideLanguageModelChatInformation(options: { silent: boolean }, token: vscode.CancellationToken): Promise<ProxyHubModel[]> {
        const { serverUrl } = getConfig();
        if (!serverUrl) {
            return [];
        }
        try {
            const models = await this.fetchModels(token);
            this.log.info(`Loaded ${models.length} models from ${serverUrl}`);
            return models;
        } catch (err) {
            const message = (err as Error).message;
            this.log.error(`Failed to load models from ${serverUrl}: ${message}`);
            if (!options.silent) {
                vscode.window.showErrorMessage(vscode.l10n.t("ProxyHub: cannot reach {0}. Check the server URL and API key.\n{1}", serverUrl, message));
            }
            return [];
        }
    }

    /** Builds the Chat Completions request body. */
    buildRequestBody(model: ProxyHubModel, messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions): Record<string, unknown> {
        const { reasoningEffort } = getConfig();
        const body: Record<string, unknown> = {
            model: model.id,
            messages: convertMessages(messages),
            stream: true,
            stream_options: { include_usage: true },
            ...convertTools(options),
        };
        if (reasoningEffort && model.reasoningEfforts.includes(reasoningEffort)) {
            body.reasoning_effort = reasoningEffort;
        }
        for (const key of FORWARDED_MODEL_OPTIONS) {
            const value = options.modelOptions?.[key];
            if (value !== undefined) {
                body[key] = value;
            }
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
        const body = this.buildRequestBody(model, messages, options);
        this.log.debug(`POST ${serverUrl}/v1/chat/completions model=${model.id} messages=${(body.messages as unknown[]).length} tools=${options.tools?.length ?? 0}`);

        const parser = new ChatCompletionStreamParser({
            report: (part) => progress.report(part),
            onUsage: (usage) => this.log.debug(`usage ${model.id}: ${JSON.stringify(usage)}`),
            onToolCall: (name, args) => this.log.trace(`tool call ${name}(${args})`),
            onWarning: (message) => this.log.warn(message),
        });

        const abort = idleAbort(timeoutMs, token);
        try {
            const res = await fetch(`${serverUrl}/v1/chat/completions`, {
                method: "POST",
                headers: { ...buildHeaders(apiKey), Accept: "text/event-stream" },
                body: JSON.stringify(body),
                signal: abort.signal,
            });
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
