import { createHash } from "crypto";
import * as vscode from "vscode";
import type { StreamCallbacks } from "./stream";

/*
 * OpenAI Responses API (Codex flavour) as used by router-for-me/pi-cliproxyapi-provider:
 * POST {root}/backend-api/codex/responses with store:false, stream:true, a leading developer
 * message instead of `instructions`, encrypted reasoning, prompt_cache_key and service_tier.
 * CLIProxyAPI serves this route for every provider it routes, translating as needed.
 */

export const RESPONSES_PATH = "/backend-api/codex/responses";

type ThinkingCtor = new (value: string | string[], id?: string, metadata?: { readonly [key: string]: unknown }) => {
    value: string | string[];
    id?: string;
    metadata?: { readonly [key: string]: unknown };
};
const ThinkingPart: ThinkingCtor | undefined = (vscode as unknown as { LanguageModelThinkingPart?: ThinkingCtor }).LanguageModelThinkingPart;

/** Metadata keys ProxyHub stores on thinking parts so reasoning can be replayed on the next turn. */
const META_ENCRYPTED = "proxyhubEncryptedContent";
const META_MODEL = "proxyhubModel";

type InputContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail?: string } | { type: "output_text"; text: string };

export type ResponsesInputItem =
    | { type: "message"; role: "developer" | "user" | "assistant"; content: InputContent[] }
    | { type: "function_call"; call_id: string; name: string; arguments: string }
    | { type: "function_call_output"; call_id: string; output: string }
    | { type: "reasoning"; id: string; encrypted_content: string; summary: [] };

const ROLE_SYSTEM = 3;
const decoder = new TextDecoder();

function isTextMime(mime: string): boolean {
    return mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json");
}

function dataUrl(part: vscode.LanguageModelDataPart): string {
    return `data:${part.mimeType};base64,${Buffer.from(part.data).toString("base64")}`;
}

function toolResultText(part: vscode.LanguageModelToolResultPart, images: InputContent[]): string {
    const out: string[] = [];
    for (const c of part.content) {
        if (c instanceof vscode.LanguageModelTextPart) {
            out.push(c.value);
        } else if (c instanceof vscode.LanguageModelPromptTsxPart) {
            out.push(JSON.stringify(c.value));
        } else if (c instanceof vscode.LanguageModelDataPart) {
            if (c.mimeType.startsWith("image/")) {
                images.push({ type: "input_image", image_url: dataUrl(c) });
                out.push("[image attached below]");
            } else if (isTextMime(c.mimeType)) {
                out.push(decoder.decode(c.data));
            }
        }
    }
    return out.join("");
}

function asThinking(part: unknown): { id?: string; metadata?: { readonly [key: string]: unknown } } | undefined {
    return ThinkingPart && part instanceof ThinkingPart ? part : undefined;
}

/**
 * Converts VS Code chat messages into Responses `input` items. Encrypted reasoning from earlier
 * turns is replayed only when it was produced by the same model.
 */
export function convertToResponsesInput(messages: readonly vscode.LanguageModelChatRequestMessage[], modelId: string): ResponsesInputItem[] {
    const items: ResponsesInputItem[] = [];
    for (const msg of messages) {
        const role = msg.role as number;

        if (role === ROLE_SYSTEM) {
            const text = msg.content
                .filter((p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart)
                .map((p) => p.value)
                .join("");
            if (text) {
                items.push({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
            }
            continue;
        }

        if (role === vscode.LanguageModelChatMessageRole.Assistant) {
            let text = "";
            const flushText = () => {
                if (text) {
                    items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
                    text = "";
                }
            };
            for (const part of msg.content) {
                const thinking = asThinking(part);
                if (thinking) {
                    const encrypted = thinking.metadata?.[META_ENCRYPTED];
                    if (thinking.id && typeof encrypted === "string" && thinking.metadata?.[META_MODEL] === modelId) {
                        flushText();
                        items.push({ type: "reasoning", id: thinking.id, encrypted_content: encrypted, summary: [] });
                    }
                } else if (part instanceof vscode.LanguageModelTextPart) {
                    text += part.value;
                } else if (part instanceof vscode.LanguageModelToolCallPart) {
                    flushText();
                    items.push({ type: "function_call", call_id: part.callId, name: part.name, arguments: JSON.stringify(part.input ?? {}) });
                }
            }
            flushText();
            continue;
        }

        const content: InputContent[] = [];
        const toolImages: InputContent[] = [];
        for (const part of msg.content) {
            if (part instanceof vscode.LanguageModelToolResultPart) {
                items.push({ type: "function_call_output", call_id: part.callId, output: toolResultText(part, toolImages) });
            } else if (part instanceof vscode.LanguageModelTextPart) {
                content.push({ type: "input_text", text: part.value });
            } else if (part instanceof vscode.LanguageModelDataPart) {
                if (part.mimeType.startsWith("image/")) {
                    content.push({ type: "input_image", image_url: dataUrl(part) });
                } else if (isTextMime(part.mimeType)) {
                    content.push({ type: "input_text", text: decoder.decode(part.data) });
                }
            }
        }
        const all = [...toolImages, ...content];
        if (all.length > 0) {
            items.push({ type: "message", role: "user", content: all });
        }
    }
    return items;
}

/** Stable per-conversation key (system prompt + first user message) for upstream prompt caching. */
export function promptCacheKey(modelId: string, input: readonly ResponsesInputItem[]): string {
    const hash = createHash("sha256");
    hash.update(modelId);
    let users = 0;
    for (const item of input) {
        if (item.type !== "message") {
            continue;
        }
        if (item.role === "developer" || (item.role === "user" && users++ === 0)) {
            for (const c of item.content) {
                hash.update(c.type === "input_image" ? c.image_url.slice(0, 256) : c.text);
            }
        }
        if (users > 0) {
            break;
        }
    }
    return `proxyhub-${hash.digest("hex").slice(0, 32)}`;
}

export function convertResponsesTools(options: vscode.ProvideLanguageModelChatResponseOptions): Record<string, unknown> {
    if (!options.tools || options.tools.length === 0) {
        return {};
    }
    const tools = options.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.inputSchema ?? { type: "object", properties: {} },
    }));
    let toolChoice: unknown = "auto";
    if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
        toolChoice = tools.length === 1 ? { type: "function", name: tools[0].name } : "required";
    }
    return { tools, tool_choice: toolChoice, parallel_tool_calls: true };
}

interface ResponsesEvent {
    type?: string;
    delta?: string;
    item_id?: string;
    output_index?: number;
    item?: {
        type?: string;
        id?: string;
        call_id?: string;
        name?: string;
        arguments?: string;
        encrypted_content?: string | null;
    };
    response?: { usage?: unknown; error?: { message?: string } | null; status?: string; incomplete_details?: { reason?: string } | null };
    error?: { message?: string } | string;
    message?: string;
}

/**
 * Parses a Responses SSE stream (`event:`/`data:` lines) into VS Code response parts:
 * output text, reasoning summaries as thinking, function calls, and encrypted reasoning
 * as a thinking part carrying metadata for replay.
 */
export class ResponsesStreamParser {
    private buffer = "";
    private readonly emittedCalls = new Set<string>();
    private readonly callArgs = new Map<string, { callId: string; name: string; args: string }>();
    private sawSummaryDelta = false;
    private completed = false;

    constructor(
        private readonly modelId: string,
        private readonly cb: StreamCallbacks,
    ) {}

    push(chunk: string): void {
        this.buffer += chunk;
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
            this.handleLine(line);
        }
    }

    end(): void {
        if (this.buffer.trim()) {
            this.handleLine(this.buffer);
            this.buffer = "";
        }
        // Emit calls whose output_item.done never arrived (truncated stream).
        for (const [itemId, c] of this.callArgs) {
            this.emitCall(itemId, c.callId, c.name, c.args);
        }
        if (!this.completed) {
            this.cb.onWarning?.("Responses stream ended without response.completed");
        }
    }

    private handleLine(line: string): void {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) {
            return;
        }
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") {
            return;
        }
        let ev: ResponsesEvent;
        try {
            ev = JSON.parse(payload);
        } catch {
            this.cb.onWarning?.(`Ignoring unparsable SSE line: ${payload.slice(0, 200)}`);
            return;
        }
        this.handleEvent(ev);
    }

    private handleEvent(ev: ResponsesEvent): void {
        switch (ev.type) {
            case "response.output_text.delta":
                if (ev.delta) {
                    this.cb.report(new vscode.LanguageModelTextPart(ev.delta));
                }
                return;
            case "response.reasoning_summary_text.delta":
            case "response.reasoning_text.delta":
                if (ev.delta && ThinkingPart) {
                    this.sawSummaryDelta = true;
                    this.cb.report(new ThinkingPart(ev.delta) as unknown as vscode.LanguageModelResponsePart);
                }
                return;
            case "response.reasoning_summary_part.done":
                if (this.sawSummaryDelta && ThinkingPart) {
                    this.cb.report(new ThinkingPart("\n\n") as unknown as vscode.LanguageModelResponsePart);
                }
                return;
            case "response.output_item.added":
                if (ev.item?.type === "function_call" && ev.item.id) {
                    this.callArgs.set(ev.item.id, { callId: ev.item.call_id ?? "", name: ev.item.name ?? "", args: ev.item.arguments ?? "" });
                }
                return;
            case "response.function_call_arguments.delta": {
                const c = ev.item_id ? this.callArgs.get(ev.item_id) : undefined;
                if (c && ev.delta) {
                    c.args += ev.delta;
                }
                return;
            }
            case "response.output_item.done": {
                const item = ev.item;
                if (!item) {
                    return;
                }
                if (item.type === "function_call") {
                    const pending = item.id ? this.callArgs.get(item.id) : undefined;
                    this.emitCall(item.id ?? item.call_id ?? "", item.call_id ?? pending?.callId ?? "", item.name ?? pending?.name ?? "", item.arguments ?? pending?.args ?? "");
                } else if (item.type === "reasoning" && item.id && item.encrypted_content && ThinkingPart) {
                    this.cb.report(new ThinkingPart("", item.id, { [META_ENCRYPTED]: item.encrypted_content, [META_MODEL]: this.modelId }) as unknown as vscode.LanguageModelResponsePart);
                }
                return;
            }
            case "response.completed":
            case "response.done":
                this.completed = true;
                if (ev.response?.usage) {
                    this.cb.onUsage?.(ev.response.usage);
                }
                return;
            case "response.incomplete":
                this.completed = true;
                if (ev.response?.usage) {
                    this.cb.onUsage?.(ev.response.usage);
                }
                this.cb.onWarning?.(`Response incomplete: ${ev.response?.incomplete_details?.reason ?? "unknown reason"}`);
                return;
            case "response.failed":
                throw new Error(`Server error: ${ev.response?.error?.message ?? "response failed"}`);
            case "error": {
                const message = typeof ev.error === "string" ? ev.error : ev.error?.message ?? ev.message ?? JSON.stringify(ev);
                throw new Error(`Server error: ${message}`);
            }
            default:
                return;
        }
    }

    private emitCall(itemId: string, callId: string, name: string, args: string): void {
        this.callArgs.delete(itemId);
        const key = callId || itemId;
        if (this.emittedCalls.has(key)) {
            return;
        }
        this.emittedCalls.add(key);
        if (!name) {
            this.cb.onWarning?.(`Dropping function call without a name (args: ${args.slice(0, 200)})`);
            return;
        }
        let input: object = {};
        if (args.trim()) {
            try {
                const parsed = JSON.parse(args);
                input = parsed && typeof parsed === "object" ? parsed : { value: parsed };
            } catch {
                this.cb.onWarning?.(`Function call ${name} has invalid JSON arguments: ${args.slice(0, 200)}`);
                return;
            }
        }
        this.cb.onToolCall?.(name, args);
        this.cb.report(new vscode.LanguageModelToolCallPart(callId || `call_proxyhub_${key}`, name, input));
    }
}
