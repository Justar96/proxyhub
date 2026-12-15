import * as assert from "assert";
import * as http from "http";
import { AddressInfo } from "net";
import * as vscode from "vscode";
import { ModelCacheStore, STALE_TTL_MS, mergeCatalog } from "../cache";
import { parseModelsResponse } from "../catalog";
import { convertMessages, convertTools } from "../convert";
import { findTokenLimits, parseTokenCount, patternMatches } from "../limits";
import { ProxyHubProvider } from "../provider";
import { ResponsesStreamParser, convertResponsesTools, convertToResponsesInput, promptCacheKey } from "../responses";
import { ApiKeyStore } from "../secrets";
import { ChatCompletionStreamParser } from "../stream";

type Msg = vscode.LanguageModelChatRequestMessage;
const msg = (role: number, content: unknown[]): Msg => ({ role: role as vscode.LanguageModelChatMessageRole, content, name: undefined });
const USER = vscode.LanguageModelChatMessageRole.User;
const ASSISTANT = vscode.LanguageModelChatMessageRole.Assistant;
const SYSTEM = 3;

suite("convertMessages", () => {
    test("keeps system prompt, tool calls, tool results and images in OpenAI order", () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const out = convertMessages([
            msg(SYSTEM, [new vscode.LanguageModelTextPart("You are Copilot.")]),
            msg(USER, [new vscode.LanguageModelTextPart("read a.ts"), vscode.LanguageModelDataPart.image(png, "image/png")]),
            msg(ASSISTANT, [new vscode.LanguageModelTextPart("Reading."), new vscode.LanguageModelToolCallPart("call_1", "read_file", { path: "a.ts" })]),
            msg(USER, [
                new vscode.LanguageModelToolResultPart("call_1", [new vscode.LanguageModelTextPart("export const a = 1;")]),
                new vscode.LanguageModelTextPart("now explain"),
            ]),
        ]);

        assert.deepStrictEqual(out[0], { role: "system", content: "You are Copilot." });
        assert.strictEqual(out[1].role, "user");
        assert.deepStrictEqual(out[1].content, [
            { type: "text", text: "read a.ts" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
        ]);
        assert.deepStrictEqual(out[2], {
            role: "assistant",
            content: "Reading.",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
        });
        assert.deepStrictEqual(out[3], { role: "tool", tool_call_id: "call_1", content: "export const a = 1;" });
        assert.deepStrictEqual(out[4], { role: "user", content: "now explain" });
        assert.strictEqual(out.length, 5);
    });

    test("assistant message with only tool calls has null content; cache_control data parts are dropped", () => {
        const out = convertMessages([
            msg(ASSISTANT, [new vscode.LanguageModelToolCallPart("c", "t", {})]),
            msg(USER, [new vscode.LanguageModelToolResultPart("c", [new vscode.LanguageModelTextPart("ok")]), new vscode.LanguageModelDataPart(new TextEncoder().encode("ephemeral"), "cache_control")]),
        ]);
        assert.strictEqual(out.length, 2);
        assert.strictEqual((out[0] as { content: unknown }).content, null);
        assert.deepStrictEqual(out[1], { role: "tool", tool_call_id: "c", content: "ok" });
    });

    test("tool result images go in a follow-up user message", () => {
        const out = convertMessages([msg(USER, [new vscode.LanguageModelToolResultPart("c", [vscode.LanguageModelDataPart.image(new Uint8Array([1]), "image/png")])])]);
        assert.strictEqual(out[0].role, "tool");
        assert.strictEqual(out[1].role, "user");
        assert.deepStrictEqual(out[1].content, [{ type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } }]);
    });
});

suite("convertTools", () => {
    const tool = { name: "read_file", description: "Read", inputSchema: { type: "object", properties: {} } };
    test("required mode with one tool forces that function", () => {
        const r = convertTools({ tools: [tool], toolMode: vscode.LanguageModelChatToolMode.Required });
        assert.deepStrictEqual(r.tool_choice, { type: "function", function: { name: "read_file" } });
    });
    test("required mode with many tools uses 'required'; auto mode omits tool_choice", () => {
        const many = [tool, { ...tool, name: "x" }];
        assert.strictEqual(convertTools({ tools: many, toolMode: vscode.LanguageModelChatToolMode.Required }).tool_choice, "required");
        assert.strictEqual(convertTools({ tools: many, toolMode: vscode.LanguageModelChatToolMode.Auto }).tool_choice, undefined);
        assert.deepStrictEqual(convertTools({ tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto }), {});
    });
});

suite("ChatCompletionStreamParser", () => {
    function run(chunks: string[]) {
        const parts: unknown[] = [];
        const p = new ChatCompletionStreamParser({ report: (x) => parts.push(x) });
        chunks.forEach((c) => p.push(c));
        p.end();
        return parts;
    }
    const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

    test("streams text split across chunk boundaries", () => {
        const body = sse({ choices: [{ delta: { content: "Hel" } }] }) + sse({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
        const parts = run([body.slice(0, 17), body.slice(17)]);
        assert.deepStrictEqual(
            parts.map((p) => (p as vscode.LanguageModelTextPart).value),
            ["Hel", "lo"],
        );
    });

    test("assembles tool call fragments and flushes even when finish_reason is 'stop'", () => {
        const parts = run([
            sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "run", arguments: '{"cmd":' } }] } }] }),
            sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] }),
            sse({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        ]);
        assert.strictEqual(parts.length, 1);
        const call = parts[0] as vscode.LanguageModelToolCallPart;
        assert.ok(call instanceof vscode.LanguageModelToolCallPart);
        assert.strictEqual(call.callId, "call_9");
        assert.deepStrictEqual(call.input, { cmd: "ls" });
    });

    test("flushes pending tool calls at end of stream without finish_reason", () => {
        const parts = run([sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "a", arguments: "{}" } }] } }] })]);
        assert.strictEqual(parts.length, 1);
        assert.ok((parts[0] as vscode.LanguageModelToolCallPart).callId.startsWith("call_proxyhub_"));
    });

    test("reasoning_content becomes a thinking part when the API exists", () => {
        const parts = run([sse({ choices: [{ delta: { reasoning_content: "hmm" } }] }), sse({ choices: [{ delta: { content: "A" } }] })]);
        const Thinking = (vscode as unknown as { LanguageModelThinkingPart?: new (...a: unknown[]) => unknown }).LanguageModelThinkingPart;
        if (Thinking) {
            assert.ok(parts[0] instanceof Thinking);
            assert.strictEqual((parts[0] as { value: string }).value, "hmm");
        }
        assert.strictEqual((parts[parts.length - 1] as vscode.LanguageModelTextPart).value, "A");
    });

    test("error payload throws", () => {
        assert.throws(() => run([sse({ error: { message: "quota exceeded" } })]), /quota exceeded/);
    });
});

suite("catalog", () => {
    test("maps CLIProxyAPI rich catalog entries and skips hidden ones", () => {
        const models = parseModelsResponse(
            {
                models: [
                    {
                        slug: "gpt-6.1-sol",
                        display_name: "GPT-6.1 Sol",
                        description: "Balanced",
                        context_window: 400000,
                        max_tokens: 128000,
                        input_modalities: ["text", "image"],
                        supported_reasoning_levels: [{ effort: "low" }, { effort: "High" }],
                    },
                    { slug: "internal-helper", visibility: "hide" },
                    { slug: "claude-sonnet-5.5", input_modalities: ["text"] },
                ],
            },
            "srv",
        );
        assert.deepStrictEqual(
            models.map((m) => m.id),
            ["gpt-6.1-sol", "claude-sonnet-5.5"],
        );
        const gpt = models[0];
        assert.strictEqual(gpt.name, "GPT-6.1 Sol");
        assert.strictEqual(gpt.maxOutputTokens, 128000);
        assert.strictEqual(gpt.maxInputTokens, 272000);
        assert.strictEqual(gpt.capabilities.imageInput, true);
        assert.deepStrictEqual(gpt.reasoningEfforts, ["low", "high"]);
        assert.strictEqual(models[1].capabilities.imageInput, false);
    });

    test("falls back to plain OpenAI /v1/models list", () => {
        const models = parseModelsResponse({ object: "list", data: [{ id: "gemini-3.8-flash", owned_by: "google" }] }, "srv");
        assert.strictEqual(models.length, 1);
        assert.strictEqual(models[0].family, "gemini");
        assert.strictEqual(models[0].capabilities.imageInput, true);
    });
});

suite("token limits", () => {
    test("parses counts with k/m suffixes", () => {
        assert.strictEqual(parseTokenCount("32k"), 32000);
        assert.strictEqual(parseTokenCount("1.5M"), 1500000);
        assert.strictEqual(parseTokenCount(" 8192 "), 8192);
        assert.strictEqual(parseTokenCount(4096), 4096);
        assert.strictEqual(parseTokenCount("abc"), undefined);
        assert.strictEqual(parseTokenCount("0"), undefined);
    });

    test("matches plain and provider-qualified patterns", () => {
        assert.ok(patternMatches("gpt-6*", "gpt-6.1-sol"));
        assert.ok(!patternMatches("gpt-6*", "xgpt-6"));
        assert.ok(patternMatches("openai::gpt-5*", "gpt-5.2", "openai"));
        assert.ok(!patternMatches("openai::gpt-5*", "gpt-5.2", "azure"));
        assert.ok(patternMatches("openai::gpt-5*", "gpt-5.2"), "provider part ignored when owned_by is unknown");
        assert.ok(patternMatches("claude.v1", "CLAUDE.V1"));
        assert.ok(!patternMatches("claude.v1", "claudeXv1"), "dots are literal");
    });

    test("first matching rule wins and catalog values are overridden", () => {
        const rules = [
            { pattern: "gpt-6.1*", maxInputTokens: "100k" },
            { pattern: "gpt-*", maxInputTokens: "1m", maxOutputTokens: "64k" },
        ];
        assert.deepStrictEqual(findTokenLimits(rules, "gpt-6.1-sol"), { maxInputTokens: 100000, maxOutputTokens: undefined });
        const [a, b] = parseModelsResponse(
            {
                models: [
                    { slug: "gpt-6.1-sol", context_window: 400000, max_tokens: 128000 },
                    { slug: "gpt-5", context_window: 400000, max_tokens: 128000 },
                ],
            },
            "srv",
            rules,
        );
        assert.strictEqual(a.maxInputTokens, 100000);
        assert.strictEqual(a.maxOutputTokens, 128000);
        assert.strictEqual(b.maxInputTokens, 1000000);
        assert.strictEqual(b.maxOutputTokens, 64000);
    });

    test("output-only override recomputes input from the context window", () => {
        const [m] = parseModelsResponse({ models: [{ slug: "m", context_window: 200000, max_tokens: 8000 }] }, "srv", [{ pattern: "m", maxOutputTokens: "50k" }]);
        assert.strictEqual(m.maxOutputTokens, 50000);
        assert.strictEqual(m.maxInputTokens, 150000);
    });
});


type ThinkingCtor = new (value: string, id?: string, metadata?: Record<string, unknown>) => { value: string | string[]; id?: string; metadata?: Record<string, unknown> };
const Thinking = (vscode as unknown as { LanguageModelThinkingPart?: ThinkingCtor }).LanguageModelThinkingPart;

suite("Responses API conversion", () => {
    test("system becomes a leading developer message; tool calls and outputs become items", () => {
        const items = convertToResponsesInput(
            [
                msg(SYSTEM, [new vscode.LanguageModelTextPart("You are Copilot.")]),
                msg(USER, [new vscode.LanguageModelTextPart("look"), vscode.LanguageModelDataPart.image(new Uint8Array([1]), "image/png")]),
                msg(ASSISTANT, [new vscode.LanguageModelTextPart("ok"), new vscode.LanguageModelToolCallPart("c1", "read", { p: 1 })]),
                msg(USER, [new vscode.LanguageModelToolResultPart("c1", [new vscode.LanguageModelTextPart("data")])]),
            ],
            "gpt-6",
        );
        assert.deepStrictEqual(items, [
            { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Copilot." }] },
            { type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,AQ==" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
            { type: "function_call", call_id: "c1", name: "read", arguments: '{"p":1}' },
            { type: "function_call_output", call_id: "c1", output: "data" },
        ]);
    });

    test("encrypted reasoning is replayed only for the model that produced it", function () {
        if (!Thinking) {
            this.skip();
        }
        const reasoning = new Thinking!("", "rs_1", { proxyhubEncryptedContent: "ENC", proxyhubModel: "gpt-6" });
        const history = [msg(ASSISTANT, [reasoning, new vscode.LanguageModelToolCallPart("c", "t", {})])];
        assert.deepStrictEqual(convertToResponsesInput(history, "gpt-6")[0], { type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [] });
        assert.strictEqual(convertToResponsesInput(history, "claude-5").filter((i) => i.type === "reasoning").length, 0);
    });

    test("prompt cache key is stable across turns of one conversation", () => {
        const first = convertToResponsesInput([msg(SYSTEM, [new vscode.LanguageModelTextPart("S")]), msg(USER, [new vscode.LanguageModelTextPart("Q1")])], "m");
        const later = convertToResponsesInput(
            [msg(SYSTEM, [new vscode.LanguageModelTextPart("S")]), msg(USER, [new vscode.LanguageModelTextPart("Q1")]), msg(ASSISTANT, [new vscode.LanguageModelTextPart("A")]), msg(USER, [new vscode.LanguageModelTextPart("Q2")])],
            "m",
        );
        const other = convertToResponsesInput([msg(SYSTEM, [new vscode.LanguageModelTextPart("S")]), msg(USER, [new vscode.LanguageModelTextPart("different")])], "m");
        assert.strictEqual(promptCacheKey("m", first), promptCacheKey("m", later));
        assert.notStrictEqual(promptCacheKey("m", first), promptCacheKey("m", other));
    });

    test("tools use the flat Responses shape", () => {
        const r = convertResponsesTools({ tools: [{ name: "a", description: "A", inputSchema: { type: "object" } }], toolMode: vscode.LanguageModelChatToolMode.Required });
        assert.deepStrictEqual(r, { tools: [{ type: "function", name: "a", description: "A", parameters: { type: "object" } }], tool_choice: { type: "function", name: "a" }, parallel_tool_calls: true });
    });
});

suite("ResponsesStreamParser", () => {
    const ev = (o: Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
    function run(body: string) {
        const parts: unknown[] = [];
        const usage: unknown[] = [];
        const p = new ResponsesStreamParser("gpt-6", { report: (x) => parts.push(x), onUsage: (u) => usage.push(u) });
        // Split into small chunks to exercise buffering.
        for (let i = 0; i < body.length; i += 7) {
            p.push(body.slice(i, i + 7));
        }
        p.end();
        return { parts, usage };
    }

    test("text, reasoning summary, function call and encrypted reasoning", () => {
        const { parts, usage } = run(
            ev({ type: "response.created", response: {} }) +
                ev({ type: "response.reasoning_summary_text.delta", delta: "thinking" }) +
                ev({ type: "response.output_item.done", item: { type: "reasoning", id: "rs_9", encrypted_content: "ENC" } }) +
                ev({ type: "response.output_text.delta", delta: "Hi " }) +
                ev({ type: "response.output_text.delta", delta: "there" }) +
                ev({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "run", arguments: "" } }) +
                ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"cmd"' }) +
                ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: ':"ls"}' }) +
                ev({ type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "run", arguments: '{"cmd":"ls"}' } }) +
                ev({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 7 } } }),
        );
        const text = parts.filter((p) => p instanceof vscode.LanguageModelTextPart).map((p) => (p as vscode.LanguageModelTextPart).value).join("");
        assert.strictEqual(text, "Hi there");
        const calls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart) as vscode.LanguageModelToolCallPart[];
        assert.strictEqual(calls.length, 1, "function call emitted once");
        assert.strictEqual(calls[0].callId, "call_1");
        assert.deepStrictEqual(calls[0].input, { cmd: "ls" });
        assert.deepStrictEqual(usage, [{ input_tokens: 5, output_tokens: 7 }]);
        if (Thinking) {
            const thinking = parts.filter((p) => p instanceof Thinking) as Array<InstanceType<ThinkingCtor>>;
            assert.strictEqual(thinking[0].value, "thinking");
            assert.strictEqual(thinking[1].id, "rs_9");
            assert.deepStrictEqual(thinking[1].metadata, { proxyhubEncryptedContent: "ENC", proxyhubModel: "gpt-6" });
        }
    });

    test("function call without output_item.done is flushed at end", () => {
        const { parts } = run(
            ev({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_x", name: "a" } }) +
                ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{}" }),
        );
        assert.strictEqual((parts[0] as vscode.LanguageModelToolCallPart).callId, "call_x");
    });

    test("response.failed and error events throw", () => {
        assert.throws(() => run(ev({ type: "response.failed", response: { error: { message: "usage limit reached" } } })), /usage limit reached/);
        assert.throws(() => run(ev({ type: "error", message: "bad request" })), /bad request/);
    });
});

suite("model catalog details", () => {
    test("builds the picker schema from reasoning levels and service tiers", () => {
        const [m] = parseModelsResponse(
            {
                models: [
                    {
                        slug: "gpt-6.3-astra",
                        default_reasoning_level: "medium",
                        supported_reasoning_levels: [{ effort: "low", description: "Fast" }, { effort: "medium" }, { effort: "xhigh" }],
                        service_tiers: [{ id: "priority", name: "Fast", description: "2x speed" }],
                        support_verbosity: true,
                        default_verbosity: "low",
                    },
                ],
            },
            "srv",
        );
        assert.strictEqual(m.fromCatalog, true);
        assert.strictEqual(m.verbosity, "low");
        const props = m.configurationSchema?.properties as Record<string, Record<string, unknown>>;
        assert.deepStrictEqual(props.reasoningEffort.enum, ["low", "medium", "xhigh"]);
        assert.deepStrictEqual(props.reasoningEffort.enumItemLabels, ["Low", "Medium", "Extra High"]);
        assert.strictEqual(props.reasoningEffort.default, "medium");
        assert.strictEqual(props.reasoningEffort.group, "navigation");
        assert.deepStrictEqual(props.serviceTier.enum, ["default", "priority"]);
    });

    test("reasoningEffort setting becomes the picker default when supported", () => {
        const entry = { slug: "m", default_reasoning_level: "medium", supported_reasoning_levels: ["medium", "high"] };
        const schema = (effort?: string) => (parseModelsResponse({ models: [entry] }, "srv", undefined, effort)[0].configurationSchema?.properties as Record<string, Record<string, unknown>>).reasoningEffort.default;
        assert.strictEqual(schema("high"), "high");
        assert.strictEqual(schema("xhigh"), "medium", "unsupported level falls back to the catalog default");
        assert.strictEqual(schema(undefined), "medium");
    });

    test("decisions models get no service tiers; plain lists are not catalogs", () => {
        const [m] = parseModelsResponse({ models: [{ slug: "x", supports_decisions: true, service_tiers: [{ id: "priority" }] }] }, "srv");
        assert.deepStrictEqual(m.serviceTiers, []);
        assert.strictEqual(m.configurationSchema, undefined);
        assert.strictEqual(parseModelsResponse({ data: [{ id: "y" }] }, "srv")[0].fromCatalog, false);
    });
});

suite("model cache", () => {
    test("retains recently missing models and drops them after the stale window", () => {
        const t0 = 1_000_000;
        const first = mergeCatalog(undefined, "srv", [{ slug: "a" }, { slug: "b" }], true, t0);
        const second = mergeCatalog(first, "srv", [{ slug: "a" }], true, t0 + 1000);
        assert.deepStrictEqual(second.entries.map((e) => [e.model.slug, e.staleSince]), [["a", undefined], ["b", t0 + 1000]]);
        const third = mergeCatalog(second, "srv", [{ slug: "a" }], true, t0 + 1000 + STALE_TTL_MS);
        assert.deepStrictEqual(third.entries.map((e) => e.model.slug), ["a"]);
        const back = mergeCatalog(second, "srv", [{ slug: "a" }, { slug: "b" }], true, t0 + 2000);
        assert.strictEqual(back.entries[1].staleSince, undefined, "model that returns is no longer stale");
        assert.deepStrictEqual(mergeCatalog(first, "other", [], true).entries, [], "cache of another server is ignored");
    });
});

class MemoryMemento implements vscode.Memento {
    private readonly data = new Map<string, unknown>();
    keys() {
        return [...this.data.keys()];
    }
    get<T>(key: string, defaultValue?: T): T | undefined {
        return this.data.has(key) ? (this.data.get(key) as T) : defaultValue;
    }
    async update(key: string, value: unknown) {
        if (value === undefined) {
            this.data.delete(key);
        } else {
            this.data.set(key, value);
        }
    }
}

/** Fake CLIProxyAPI: catalog, Codex Responses SSE, and Chat Completions SSE. */
class FakeServer {
    server!: http.Server;
    url = "";
    requests: Array<{ path: string; headers: http.IncomingHttpHeaders; body?: Record<string, unknown> }> = [];
    failModels = false;
    catalog: Record<string, unknown> = {
        models: [
            {
                slug: "fake-model",
                display_name: "Fake",
                context_window: 100000,
                max_tokens: 8000,
                default_reasoning_level: "medium",
                supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
                service_tiers: [{ id: "priority", name: "Fast" }],
            },
        ],
    };

    async start() {
        this.server = http.createServer((req, res) => {
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                this.requests.push({ path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
                if (req.url?.startsWith("/v1/models")) {
                    if (this.failModels) {
                        res.writeHead(503).end("busy");
                        return;
                    }
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify(this.catalog));
                    return;
                }
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                if (req.url === "/backend-api/codex/responses") {
                    const send = (o: Record<string, unknown>) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
                    send({ type: "response.output_text.delta", delta: "pong" });
                    send({ type: "response.output_item.done", item: { type: "function_call", id: "fc", call_id: "t1", name: "echo", arguments: '{"x":1}' } });
                    send({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } });
                    res.end();
                } else {
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "pong" } }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "echo", arguments: '{"x":1}' } }] }, finish_reason: "tool_calls" }] })}\n\n`);
                    res.end("data: [DONE]\n\n");
                }
            });
        });
        await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
        this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    last(pathPrefix: string) {
        return [...this.requests].reverse().find((r) => r.path.startsWith(pathPrefix));
    }
}

async function collect(resp: vscode.LanguageModelChatResponse) {
    const parts: unknown[] = [];
    for await (const p of resp.stream) {
        parts.push(p);
    }
    const text = parts.filter((p) => p instanceof vscode.LanguageModelTextPart).map((p) => (p as vscode.LanguageModelTextPart).value).join("");
    const calls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart) as vscode.LanguageModelToolCallPart[];
    return { text, calls };
}

suite("end to end through vscode.lm", () => {
    const fake = new FakeServer();
    const cfg = () => vscode.workspace.getConfiguration("proxyhub");
    const tools: vscode.LanguageModelChatTool[] = [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }];

    suiteSetup(async () => {
        await fake.start();
        const ext = vscode.extensions.all.find((e) => e.packageJSON?.name === "proxyhub");
        await ext?.activate();
        await cfg().update("serverUrl", fake.url, vscode.ConfigurationTarget.Global);
        await cfg().update("reasoningEffort", "high", vscode.ConfigurationTarget.Global);
        await cfg().update("speed", "fast", vscode.ConfigurationTarget.Global);
        // A plain-text key in settings must be migrated to secure storage and removed.
        await cfg().update("apiKey", "sk-test", vscode.ConfigurationTarget.Global);
    });

    suiteTeardown(async () => {
        fake.server.close();
        for (const key of ["serverUrl", "reasoningEffort", "speed", "apiKey", "api"]) {
            await cfg().update(key, undefined, vscode.ConfigurationTarget.Global);
        }
    });

    async function model(): Promise<vscode.LanguageModelChat> {
        let models: vscode.LanguageModelChat[] = [];
        for (let i = 0; i < 40 && models.length === 0; i++) {
            models = await vscode.lm.selectChatModels({ vendor: "proxyhub" });
            if (models.length === 0) {
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        assert.strictEqual(models.length, 1, "proxyhub model not registered");
        return models[0];
    }

    test("CLIProxyAPI catalog model streams through the Codex Responses API", async function () {
        this.timeout(20000);
        const m = await model();
        assert.strictEqual(m.id, "fake-model");
        assert.strictEqual(m.maxInputTokens, 92000);
        assert.ok(fake.last("/v1/models")?.path.includes("client_version=proxyhub"));

        const { text, calls } = await collect(await m.sendRequest([vscode.LanguageModelChatMessage.User("ping")], { tools }));
        assert.strictEqual(text, "pong");
        assert.strictEqual(calls.length, 1);
        assert.deepStrictEqual(calls[0].input, { x: 1 });

        const req = fake.last("/backend-api/codex/responses");
        assert.ok(req?.body, "request went to /backend-api/codex/responses");
        const body = req.body;
        assert.strictEqual(body.model, "fake-model");
        assert.strictEqual(body.store, false);
        assert.deepStrictEqual(body.include, ["reasoning.encrypted_content"]);
        assert.deepStrictEqual(body.reasoning, { effort: "high", summary: "auto" }, "reasoningEffort setting is the picker default");
        assert.strictEqual(body.service_tier, "priority", "proxyhub.speed=fast maps to priority");
        assert.deepStrictEqual(body.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }]);
        assert.match(String(body.prompt_cache_key), /^proxyhub-/);
        assert.strictEqual(req.headers["session-id"], body.prompt_cache_key);
        assert.strictEqual(req.headers["openai-beta"], "responses=experimental");
        assert.strictEqual(req.headers.authorization, "Bearer sk-test", "API key from secure storage is sent");

        let stored: unknown = "sk-test";
        for (let i = 0; i < 40 && stored !== undefined; i++) {
            stored = cfg().inspect("apiKey")?.globalValue;
            if (stored !== undefined) {
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        assert.strictEqual(stored, undefined, "plain-text key removed from settings");
    });

    test("per-model picker configuration overrides settings", async function () {
        this.timeout(20000);
        const m = await model();
        // `configuration` is how chat passes the picker values (proposed API); VS Code forwards it as modelConfiguration.
        const options = { tools, configuration: { reasoningEffort: "medium", serviceTier: "default" } } as vscode.LanguageModelChatRequestOptions;
        await collect(await m.sendRequest([vscode.LanguageModelChatMessage.User("ping")], options));
        const body = fake.last("/backend-api/codex/responses")!.body!;
        assert.deepStrictEqual(body.reasoning, { effort: "medium", summary: "auto" });
        assert.strictEqual(body.service_tier, "priority", "'default' tier falls back to proxyhub.speed");
    });

    test("proxyhub.api=chatCompletions uses /v1/chat/completions", async function () {
        this.timeout(20000);
        await cfg().update("api", "chatCompletions", vscode.ConfigurationTarget.Global);
        try {
            const m = await model();
            const { text, calls } = await collect(await m.sendRequest([vscode.LanguageModelChatMessage.User("ping")], { tools }));
            assert.strictEqual(text, "pong");
            assert.strictEqual(calls.length, 1);
            const body = fake.last("/v1/chat/completions")!.body!;
            assert.strictEqual(body.reasoning_effort, "high");
            assert.deepStrictEqual(body.messages, [{ role: "user", content: "ping" }]);
        } finally {
            await cfg().update("api", undefined, vscode.ConfigurationTarget.Global);
        }
    });
});

suite("provider model cache", () => {
    const fake = new FakeServer();
    const log = vscode.window.createOutputChannel("ProxyHub test", { log: true });
    const secrets: vscode.SecretStorage = {
        get: async () => undefined,
        store: async () => {},
        delete: async () => {},
        keys: async () => [],
        onDidChange: new vscode.EventEmitter<vscode.SecretStorageChangeEvent>().event,
    };
    const token = new vscode.CancellationTokenSource().token;

    suiteSetup(async () => {
        await fake.start();
        await vscode.workspace.getConfiguration("proxyhub").update("serverUrl", fake.url, vscode.ConfigurationTarget.Global);
    });
    suiteTeardown(async () => {
        fake.server.close();
        log.dispose();
        await vscode.workspace.getConfiguration("proxyhub").update("serverUrl", undefined, vscode.ConfigurationTarget.Global);
    });

    test("serves the cached catalog when the server is down", async () => {
        const memento = new MemoryMemento();
        const first = new ProxyHubProvider(log, new ApiKeyStore(secrets), new ModelCacheStore(memento));
        assert.deepStrictEqual((await first.provideLanguageModelChatInformation({ silent: true }, token)).map((m) => m.id), ["fake-model"]);

        // New session (fresh provider) with the server failing: models still come from the cache.
        fake.failModels = true;
        const second = new ProxyHubProvider(log, new ApiKeyStore(secrets), new ModelCacheStore(memento));
        const before = fake.requests.length;
        assert.deepStrictEqual((await second.provideLanguageModelChatInformation({ silent: true }, token)).map((m) => m.id), ["fake-model"]);
        await new Promise((r) => setTimeout(r, 200));
        assert.ok(fake.requests.length > before, "a background refresh was attempted");
        await assert.rejects(second.forceRefresh(), /HTTP 503/);
        assert.strictEqual((await second.provideLanguageModelChatInformation({ silent: true }, token)).length, 1, "failed refresh keeps the cache");
        first.dispose();
        second.dispose();
        fake.failModels = false;
    });
});

/**
 * Optional: run against a real CLIProxyAPI. Set PROXYHUB_CPA_URL (and PROXYHUB_CPA_KEY) and
 * PROXYHUB_CPA_MODEL to a model whose upstream answers tool requests with a tool call.
 */
suite("real CLIProxyAPI (optional)", function () {
    const url = process.env.PROXYHUB_CPA_URL;
    const modelId = process.env.PROXYHUB_CPA_MODEL;
    const cfg = () => vscode.workspace.getConfiguration("proxyhub");
    const tools: vscode.LanguageModelChatTool[] = [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: { x: { type: "number" } } } }];

    suiteSetup(async function () {
        if (!url || !modelId) {
            this.skip();
        }
        await cfg().update("serverUrl", url, vscode.ConfigurationTarget.Global);
        await cfg().update("apiKey", process.env.PROXYHUB_CPA_KEY ?? "", vscode.ConfigurationTarget.Global);
    });
    suiteTeardown(async () => {
        for (const key of ["serverUrl", "apiKey", "api"]) {
            await cfg().update(key, undefined, vscode.ConfigurationTarget.Global);
        }
    });

    async function find(): Promise<vscode.LanguageModelChat> {
        for (let i = 0; i < 40; i++) {
            const m = (await vscode.lm.selectChatModels({ vendor: "proxyhub" })).find((x) => x.id === modelId);
            if (m) {
                return m;
            }
            await new Promise((r) => setTimeout(r, 250));
        }
        throw new Error(`model ${modelId} not found`);
    }

    for (const api of ["responses", "chatCompletions"]) {
        test(`tool round trip via ${api}`, async () => {
            await cfg().update("api", api, vscode.ConfigurationTarget.Global);
            const m = await find();
            // (Consumers cannot send System messages without the languageModelSystem proposal.)
            const history = [vscode.LanguageModelChatMessage.User("call echo")];
            const options = { tools, configuration: { reasoningEffort: "high" } } as vscode.LanguageModelChatRequestOptions;
            const first = await collect(await m.sendRequest(history, options));
            assert.strictEqual(first.calls.length, 1, `expected a tool call, got text: ${first.text}`);
            assert.strictEqual(first.calls[0].name, "echo");
            assert.deepStrictEqual(first.calls[0].input, { x: 1 });

            history.push(vscode.LanguageModelChatMessage.Assistant([first.calls[0]]));
            history.push(vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(first.calls[0].callId, [new vscode.LanguageModelTextPart("1")])]));
            const second = await collect(await m.sendRequest(history, options));
            assert.strictEqual(second.calls.length, 0);
            assert.match(second.text, /after tool/);
        });
    }
});
