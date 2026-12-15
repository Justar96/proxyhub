import * as assert from "assert";
import * as http from "http";
import { AddressInfo } from "net";
import * as vscode from "vscode";
import { parseModelsResponse } from "../catalog";
import { convertMessages, convertTools } from "../convert";
import { findTokenLimits, parseTokenCount, patternMatches } from "../limits";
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

suite("end to end through vscode.lm", () => {
    let server: http.Server;
    let lastBody: Record<string, unknown> | undefined;
    let lastQuery = "";
    let lastAuth: string | undefined;

    suiteSetup(async () => {
        server = http.createServer((req, res) => {
            lastAuth = req.headers.authorization;
            if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
                lastQuery = req.url;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ models: [{ slug: "fake-model", display_name: "Fake", context_window: 100000, max_tokens: 8000, supported_reasoning_levels: [{ effort: "high" }] }] }));
                return;
            }
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                lastBody = JSON.parse(raw);
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "pong" } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "echo", arguments: '{"x":1}' } }] }, finish_reason: "tool_calls" }] })}\n\n`);
                res.end("data: [DONE]\n\n");
            });
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const port = (server.address() as AddressInfo).port;
        const ext = vscode.extensions.all.find((e) => e.packageJSON?.name === "proxyhub");
        await ext?.activate();
        const cfg = vscode.workspace.getConfiguration("proxyhub");
        await cfg.update("serverUrl", `http://127.0.0.1:${port}`, vscode.ConfigurationTarget.Global);
        await cfg.update("reasoningEffort", "high", vscode.ConfigurationTarget.Global);
        // A plain-text key in settings must be migrated to secure storage and removed.
        await cfg.update("apiKey", "sk-test", vscode.ConfigurationTarget.Global);
    });

    suiteTeardown(async () => {
        server.close();
        const cfg = vscode.workspace.getConfiguration("proxyhub");
        await cfg.update("serverUrl", undefined, vscode.ConfigurationTarget.Global);
        await cfg.update("reasoningEffort", undefined, vscode.ConfigurationTarget.Global);
        await cfg.update("apiKey", undefined, vscode.ConfigurationTarget.Global);
    });

    test("model is discoverable and a request streams text and tool calls", async function () {
        this.timeout(20000);
        let models: vscode.LanguageModelChat[] = [];
        for (let i = 0; i < 40 && models.length === 0; i++) {
            models = await vscode.lm.selectChatModels({ vendor: "proxyhub" });
            if (models.length === 0) {
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        assert.strictEqual(models.length, 1, "proxyhub model not registered");
        assert.strictEqual(models[0].id, "fake-model");
        assert.strictEqual(models[0].maxInputTokens, 92000);
        assert.ok(lastQuery.includes("client_version=proxyhub"));

        const tools: vscode.LanguageModelChatTool[] = [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }];
        const resp = await models[0].sendRequest([vscode.LanguageModelChatMessage.User("ping")], { tools });
        const parts: unknown[] = [];
        for await (const p of resp.stream) {
            parts.push(p);
        }
        const text = parts.filter((p) => p instanceof vscode.LanguageModelTextPart).map((p) => (p as vscode.LanguageModelTextPart).value).join("");
        const calls = parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart) as vscode.LanguageModelToolCallPart[];
        assert.strictEqual(text, "pong");
        assert.strictEqual(calls.length, 1);
        assert.deepStrictEqual(calls[0].input, { x: 1 });

        assert.ok(lastBody);
        assert.strictEqual(lastBody.model, "fake-model");
        assert.strictEqual(lastAuth, "Bearer sk-test", "API key from secure storage is sent");
        let stored: unknown = "sk-test";
        for (let i = 0; i < 40 && stored !== undefined; i++) {
            stored = vscode.workspace.getConfiguration("proxyhub").inspect("apiKey")?.globalValue;
            if (stored !== undefined) {
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        assert.strictEqual(stored, undefined, "plain-text key removed from settings");
        assert.strictEqual(lastBody.reasoning_effort, "high");
        assert.deepStrictEqual(lastBody.messages, [{ role: "user", content: "ping" }]);
        assert.strictEqual((lastBody.tools as unknown[]).length, 1);
    });
});
