import * as vscode from "vscode";

// OpenAI Chat Completions message shapes (only what we send).
export type OpenAIContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface OpenAIToolCall {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
}

export type OpenAIMessage =
    | { role: "system"; content: string }
    | { role: "user"; content: string | OpenAIContentPart[] }
    | { role: "assistant"; content: string | null; tool_calls?: OpenAIToolCall[] }
    | { role: "tool"; tool_call_id: string; content: string };

/** `LanguageModelChatMessageRole.System` is still a proposed API (languageModelSystem); Copilot sends it as 3. */
const ROLE_SYSTEM = 3;

const decoder = new TextDecoder();

function isImageMime(mime: string): boolean {
    return mime.startsWith("image/");
}

function isTextMime(mime: string): boolean {
    return mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json");
}

function toDataUrl(part: vscode.LanguageModelDataPart): string {
    return `data:${part.mimeType};base64,${Buffer.from(part.data).toString("base64")}`;
}

/** Flattens the content of a tool result into text and collects any images separately. */
function toolResultToText(part: vscode.LanguageModelToolResultPart, images: OpenAIContentPart[]): string {
    const out: string[] = [];
    for (const c of part.content) {
        if (c instanceof vscode.LanguageModelTextPart) {
            out.push(c.value);
        } else if (c instanceof vscode.LanguageModelPromptTsxPart) {
            out.push(JSON.stringify(c.value));
        } else if (c instanceof vscode.LanguageModelDataPart) {
            if (isImageMime(c.mimeType)) {
                images.push({ type: "image_url", image_url: { url: toDataUrl(c) } });
                out.push("[image attached below]");
            } else if (isTextMime(c.mimeType)) {
                out.push(decoder.decode(c.data));
            }
        } else if (typeof c === "string") {
            out.push(c);
        }
    }
    return out.join("");
}

/**
 * Converts VS Code chat messages into OpenAI Chat Completions messages, preserving
 * system prompts, images, assistant tool calls, and tool results.
 */
export function convertMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): OpenAIMessage[] {
    const result: OpenAIMessage[] = [];

    for (const msg of messages) {
        const role = msg.role as number;

        if (role === ROLE_SYSTEM) {
            const text = msg.content
                .filter((p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart)
                .map((p) => p.value)
                .join("");
            if (text) {
                result.push({ role: "system", content: text });
            }
            continue;
        }

        if (role === vscode.LanguageModelChatMessageRole.Assistant) {
            let text = "";
            const toolCalls: OpenAIToolCall[] = [];
            for (const part of msg.content) {
                if (part instanceof vscode.LanguageModelTextPart) {
                    text += part.value;
                } else if (part instanceof vscode.LanguageModelToolCallPart) {
                    toolCalls.push({
                        id: part.callId,
                        type: "function",
                        function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
                    });
                }
                // Thinking parts and other unknown parts are not replayed.
            }
            if (!text && toolCalls.length === 0) {
                continue;
            }
            result.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
            continue;
        }

        // User message: tool results must come first (right after the assistant tool_calls),
        // followed by any regular user content.
        const userParts: OpenAIContentPart[] = [];
        const toolImages: OpenAIContentPart[] = [];
        for (const part of msg.content) {
            if (part instanceof vscode.LanguageModelToolResultPart) {
                result.push({ role: "tool", tool_call_id: part.callId, content: toolResultToText(part, toolImages) });
            } else if (part instanceof vscode.LanguageModelTextPart) {
                userParts.push({ type: "text", text: part.value });
            } else if (part instanceof vscode.LanguageModelDataPart) {
                if (isImageMime(part.mimeType)) {
                    userParts.push({ type: "image_url", image_url: { url: toDataUrl(part) } });
                } else if (isTextMime(part.mimeType)) {
                    userParts.push({ type: "text", text: decoder.decode(part.data) });
                }
                // Other mime types (e.g. Copilot's "cache_control" markers) are dropped.
            }
        }

        // Tool messages can only carry text, so images returned by tools go in a follow-up user message.
        const allParts = [...toolImages, ...userParts];
        if (allParts.length === 0) {
            continue;
        }
        if (allParts.every((p) => p.type === "text")) {
            result.push({ role: "user", content: allParts.map((p) => (p as { text: string }).text).join("") });
        } else {
            result.push({ role: "user", content: allParts });
        }
    }

    return result;
}

/** Builds the `tools` and `tool_choice` request fields. */
export function convertTools(options: vscode.ProvideLanguageModelChatResponseOptions): Record<string, unknown> {
    if (!options.tools || options.tools.length === 0) {
        return {};
    }
    const tools = options.tools.map((t) => ({
        type: "function",
        function: {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema ?? { type: "object", properties: {} },
        },
    }));
    if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
        const toolChoice = tools.length === 1 ? { type: "function", function: { name: tools[0].function.name } } : "required";
        return { tools, tool_choice: toolChoice };
    }
    return { tools };
}

/** Rough token estimate for any message part (text, tool call, tool result, data). */
export function estimateTokens(text: string | vscode.LanguageModelChatRequestMessage): number {
    if (typeof text === "string") {
        return Math.ceil(text.length / 3.5);
    }
    let chars = 0;
    let images = 0;
    for (const part of text.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
            chars += part.value.length;
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
            chars += part.name.length + JSON.stringify(part.input ?? {}).length;
        } else if (part instanceof vscode.LanguageModelToolResultPart) {
            for (const c of part.content) {
                if (c instanceof vscode.LanguageModelTextPart) {
                    chars += c.value.length;
                } else {
                    chars += JSON.stringify(c)?.length ?? 0;
                }
            }
        } else if (part instanceof vscode.LanguageModelDataPart) {
            if (isImageMime(part.mimeType)) {
                images++;
            } else if (isTextMime(part.mimeType)) {
                chars += part.data.byteLength;
            }
        }
    }
    // ~765 tokens is a typical cost for one high-detail image tile set.
    return Math.ceil(chars / 3.5) + images * 765;
}
