# VS Code Copilot custom model providers — state of the API (Dec 2026)

Research notes for ProxyHub. Sources: `microsoft/vscode` `src/vscode-dts` (main), `microsoft/vscode-docs` release notes 1.103–1.152,
and the [Language Model Chat Provider guide](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider).

## Timeline

| VS Code | What changed |
|---|---|
| 1.103 (Jul 2025) | `LanguageModelChatProvider` shipped as a proposed API |
| 1.104 (Aug 2025) | API **finalized** (stable): `lm.registerLanguageModelChatProvider` + `contributes.languageModelChatProviders` |
| 1.105 | Better edit tools for BYOK/custom models; vsce auto-adds the `language-models` Marketplace tag |
| 1.106–1.107 | Language Models editor, **Add Models...** button, provider gear → `managementCommand` |
| 1.109 (Jan 2026) | Proposed: providers declare a `configuration` JSON schema in the contribution; VS Code renders the UI, stores `secret` fields, and passes values in. Meant to **replace `managementCommand`** in time. Multiple configurations per provider |
| 1.117 (Apr 2026) | BYOK opened to Copilot Business/Enterprise. Admins can turn it off with the "Bring Your Own Language Model Key" policy, which also covers extension-contributed providers |
| 1.125 | **Install Model Providers** button: opens the Extensions view filtered to provider extensions |
| 1.127 | Built-in Ollama provider deprecated in favor of an extension, so Microsoft is moving toward providers living in extensions |
| 1.142 | Redesigned model picker with Copilot/BYOK tabs and per-model thinking-level and context-size controls (driven by `configurationSchema`) |

## Stable API (safe for the Marketplace)

```ts
vscode.lm.registerLanguageModelChatProvider(vendor, provider)

interface LanguageModelChatProvider<T extends LanguageModelChatInformation> {
  onDidChangeLanguageModelChatInformation?: Event<void>;
  provideLanguageModelChatInformation(options: { silent: boolean }, token): ProviderResult<T[]>;
  provideLanguageModelChatResponse(model, messages, options /* tools, toolMode, modelOptions */, progress, token): Thenable<void>;
  provideTokenCount(model, text: string | LanguageModelChatRequestMessage, token): Thenable<number>;
}
```

- Model info includes `id, name, family, version, maxInputTokens, maxOutputTokens, tooltip?, detail?, capabilities { imageInput?, toolCalling?: boolean | number }`.
- Input and output parts are `LanguageModelTextPart | LanguageModelToolCallPart | LanguageModelToolResultPart | LanguageModelDataPart`.
- `silent: true` means do not prompt; return `[]` if the provider is not configured.

## Proposed API (Insiders / `enabledApiProposals`, user must allow)

- `chatProvider`: `maxContextWindowTokens`, `isBYOK`, `statusIcon` (being finalized, vscode#339168), `configurationSchema` (per-model options such as reasoning effort, shown in the picker), `warningText`/`infoText`, `capabilities.editTools` (`find-replace`, `multi-find-replace`, `apply-patch`, `code-rewrite`), `options.modelConfiguration`, `options.requestInitiator`, `PrepareLanguageModelChatModelOptions.configuration` (the 1.109 provider-config schema, now folded into this proposal).
- `languageModelThinkingPart`: `LanguageModelThinkingPart` for streaming reasoning, plus `includeEncryptedThinking` for replaying reasoning state.
- `languageModelSystem`: `LanguageModelChatMessageRole.System = 3`. **Copilot sends its system prompt with this role.**
- `languageModelCapabilities`: `apiType` (ChatCompletions / Responses / Messages), `adaptiveThinking`.

Pattern used by providers that ship on the Marketplace (for example Unify Chat Provider): list the proposals in `enabledApiProposals`. VS Code then asks the user to allow them. The extension must still work without them, so feature-detect at runtime (`'LanguageModelThinkingPart' in vscode`).

## CLIProxyAPI specifics

- `GET /v1/models` returns only `id/object/created/owned_by`.
- `GET /v1/models?client_version=<anything>` returns the **rich catalog** (`{ models: [...] }`, Codex client format, synthesized for every routed provider). It includes `slug`, `display_name`, `description`, `context_window`, `max_tokens`, `input_modalities`, `supported_reasoning_levels[].effort`, and `visibility: "hide"`. A non-dotted version string keeps the modern reasoning levels (`max`, `ultra`). `pi` also adds `supports_decisions` and `cpa_capabilities.web_search`.
  This is what router-for-me/pi-cliproxyapi-provider uses. ProxyHub sends `client_version=proxyhub`.
- Chat Completions streams reasoning as `choices[0].delta.reasoning_content` and accepts `reasoning_effort` in requests.
- pi-cliproxyapi-provider sends inference to `{root}/backend-api/codex/responses`, which is the same handler as `/v1/responses`. It uses pi-ai's openai-codex-responses request: `store:false`, `stream:true`, the system prompt as the first `developer` input item, `include:["reasoning.encrypted_content"]`, `prompt_cache_key`, `parallel_tool_calls:true`, `reasoning:{effort,summary:"auto"}`, `service_tier`, plus `OpenAI-Beta: responses=experimental` and `session-id` headers. ProxyHub does the same (WebSocket transport is not implemented).
- Catalog `service_tiers` entries look like `[{id:"priority",name:"Fast",description}]`. pi's `/fast` maps to `priority` and `/ultrafast` to `ultrafast`, and only applies when the list is non-empty (never for `supports_decisions` models).
- pi caches the catalog per base URL and refreshes it in the background. Models missing from a refresh are retained for 7 days (`DEFAULT_MODEL_STALE_TTL_MS`).
- The VS Code extension host forwards `configurationSchema` and `modelConfiguration` without checking the `chatProvider` proposal (only `editTools`, `apiType` and `requiresAuthorization` are gated). It also accepts `LanguageModelThinkingPart` from any provider. Copilot round-trips thinking parts (text, id, metadata) to extension providers and sets `includeEncryptedThinking: true`. VS Code applies schema defaults to `modelConfiguration`, so a provider cannot tell "not picked" from "picked the default".
- The management API is moving from `/v0/management` to `/v8/management` on 2027-01-01.

## Gaps in the upstream code (all fixed in ProxyHub; ProxyHub is MIT-licensed)

1. `convertMessages` keeps only text parts. **Tool calls and tool results are dropped**, so multi-turn agent mode cannot work.
2. Any role that is not User is mapped to `assistant`, so the system prompt (role 3) becomes an assistant message.
3. Images (`LanguageModelDataPart`) are dropped even when `imageInput` is reported.
4. `toolMode` (Required) is ignored. There is no `max_tokens` and no reasoning/thinking handling.
5. Tool calls are emitted only when `finish_reason === "tool_calls"`. Some backends end with `stop`, so flush on stream end too.
6. Capabilities and token limits are guessed from regexes on the model name. Allow overrides (the README documents `customTokenLimits`, but it is not implemented).
7. The README and `resources/settings.html` describe settings that the source does not have (`logUsageStats`, `logToolCalls`, `logLevel`, `customTokenLimits`, a webview settings page).
8. The API key is stored in plain settings. Move it to `context.secrets`.
9. There is no LICENSE file upstream, even though the README says MIT.

## Reference implementations

- microsoft/vscode-extension-samples `chat-model-provider-sample` (minimal)
- huggingface/huggingface-vscode-chat (stable API only, OpenAI-compatible)
- smallmain/vscode-unify-chat-provider (uses proposals, multi-protocol)
- maxdewald/vscode-universal-chat-provider (manages a CLIProxyAPI process itself)
- microsoft/vscode `extensions/copilot` (Copilot Chat is now in-tree; BYOK providers live there)
