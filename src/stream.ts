import * as vscode from "vscode";

// One SSE chunk from /v1/chat/completions (stream: true).
interface ChatCompletionChunk {
    choices?: Array<{
        delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{
                index?: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
            }>;
        };
        finish_reason?: string | null;
    }>;
    usage?: unknown;
    error?: { message?: string } | string;
}

/**
 * `LanguageModelThinkingPart` is a proposed API type, but the extension host exports the class
 * and accepts it from providers without the proposal being enabled. Feature-detect it so older
 * VS Code builds fall back to dropping reasoning text.
 */
type ThinkingPartCtor = new (value: string) => unknown;
const ThinkingPart: ThinkingPartCtor | undefined = (vscode as unknown as { LanguageModelThinkingPart?: ThinkingPartCtor }).LanguageModelThinkingPart;

export interface StreamCallbacks {
    report(part: vscode.LanguageModelResponsePart): void;
    onUsage?(usage: unknown): void;
    onToolCall?(name: string, args: string): void;
    onWarning?(message: string): void;
}

/**
 * Incrementally parses an OpenAI Chat Completions SSE stream and reports VS Code response parts.
 * Tool call fragments are buffered and flushed on `finish_reason` or at the end of the stream.
 */
export class ChatCompletionStreamParser {
    private buffer = "";
    private readonly toolCalls = new Map<number, { id: string; name: string; args: string }>();
    private callCounter = 0;

    constructor(private readonly cb: StreamCallbacks) {}

    /** Feed raw bytes/text from the response body. Throws if the stream carries an error object. */
    push(chunk: string): void {
        this.buffer += chunk;
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
            this.handleLine(line);
        }
    }

    /** Call once the response body has ended. */
    end(): void {
        if (this.buffer.trim()) {
            this.handleLine(this.buffer);
            this.buffer = "";
        }
        this.flushToolCalls();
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

        let data: ChatCompletionChunk;
        try {
            data = JSON.parse(payload);
        } catch {
            this.cb.onWarning?.(`Ignoring unparsable SSE line: ${payload.slice(0, 200)}`);
            return;
        }

        if (data.error) {
            const message = typeof data.error === "string" ? data.error : data.error.message ?? JSON.stringify(data.error);
            throw new Error(`Server error: ${message}`);
        }
        if (data.usage) {
            this.cb.onUsage?.(data.usage);
        }

        const choice = data.choices?.[0];
        if (!choice) {
            return;
        }
        const delta = choice.delta ?? {};

        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (reasoning && ThinkingPart) {
            this.cb.report(new ThinkingPart(reasoning) as vscode.LanguageModelResponsePart);
        }

        if (delta.content) {
            this.cb.report(new vscode.LanguageModelTextPart(delta.content));
        }

        if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
                const index = tc.index ?? 0;
                let entry = this.toolCalls.get(index);
                if (!entry) {
                    entry = { id: "", name: "", args: "" };
                    this.toolCalls.set(index, entry);
                }
                if (tc.id) {
                    entry.id = tc.id;
                }
                if (tc.function?.name) {
                    entry.name = tc.function.name;
                }
                if (tc.function?.arguments) {
                    entry.args += tc.function.arguments;
                }
            }
        }

        // Some backends finish tool calls with "stop" instead of "tool_calls", so flush on any finish.
        if (choice.finish_reason && this.toolCalls.size > 0) {
            this.flushToolCalls();
        }
    }

    private flushToolCalls(): void {
        if (this.toolCalls.size === 0) {
            return;
        }
        const ordered = [...this.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        this.toolCalls.clear();
        for (const tc of ordered) {
            if (!tc.name) {
                this.cb.onWarning?.(`Dropping tool call without a name (args: ${tc.args.slice(0, 200)})`);
                continue;
            }
            let input: object = {};
            if (tc.args.trim()) {
                try {
                    const parsed = JSON.parse(tc.args);
                    input = parsed && typeof parsed === "object" ? parsed : { value: parsed };
                } catch {
                    this.cb.onWarning?.(`Tool call ${tc.name} has invalid JSON arguments: ${tc.args.slice(0, 200)}`);
                    continue;
                }
            }
            const id = tc.id || `call_proxyhub_${Date.now().toString(36)}_${this.callCounter++}`;
            this.cb.onToolCall?.(tc.name, tc.args);
            this.cb.report(new vscode.LanguageModelToolCallPart(id, tc.name, input));
        }
    }
}
