# Change Log

All notable changes to the "proxyhub" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

- Licensed under MIT (`LICENSE`).

- Follows router-for-me/pi-cliproxyapi-provider: chat goes through the Codex Responses API (`/backend-api/codex/responses`) when the server returns CLIProxyAPI's catalog (`proxyhub.api`, default `auto`). Requests use `store:false`, a developer message, `include: ["reasoning.encrypted_content"]`, `prompt_cache_key` and `service_tier`.
- Encrypted reasoning is passed back to the model that produced it; reasoning summaries are streamed as thinking.
- Model picker gets **Effort Level** and **Speed** options from the catalog (`configurationSchema`); `proxyhub.reasoningEffort` becomes the picker default.
- New `proxyhub.speed` (standard / fast / ultrafast), matching pi's `/fast` and `/ultrafast`.
- Model list is cached per server in global state, served immediately and refreshed in the background; models missing from a refresh stay listed for 7 days. **Refresh Available Models** forces a refresh.
- Tested against CLIProxyAPI 8.1.27 with an OpenAI-compatible upstream (optional test suite).

- Renamed to ProxyHub (vendor `proxyhub`, settings and commands under `proxyhub.*`).
- Agent mode: assistant tool calls and tool results are now sent back to the server, so multi-turn tool use works.
- System prompts are sent as `system` messages instead of `assistant`.
- Image inputs (user attachments and tool-result images) are sent as `image_url` parts.
- `toolMode: Required` maps to `tool_choice`; tool calls are flushed on any finish reason or at the end of the stream.
- Reasoning from `reasoning_content` is streamed as thinking when the VS Code build supports it.
- Model list uses CLIProxyAPI's rich catalog (`/v1/models?client_version=...`) for names, context windows, output limits, image support and reasoning levels, with name-based guessing only as a fallback.
- New `proxyhub.reasoningEffort` setting.
- Request timeout is now an inactivity timeout, so long streams are not cut off.
- Requires VS Code 1.106+.
- API key is stored in SecretStorage; a key in the old `proxyhub.apiKey` setting is migrated and removed from settings.
- `proxyhub.customTokenLimits` is implemented (ordered wildcard rules, `32k`/`1m` values).
- The configure command tests the connection and reports the model count; new **ProxyHub: Show Log** command.
- Logging uses a log output channel (`info`/`debug`/`trace` via the standard log level); the undocumented `logUsageStats`, `logToolCalls` and `logLevel` settings were dropped from the docs.
- English UI with Simplified Chinese translations (`package.nls.zh-cn.json`, `l10n/bundle.l10n.zh-cn.json`).
- README rewritten; the unused settings webview and screenshots are no longer packaged.

- Initial release