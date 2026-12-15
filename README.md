# ProxyHub

> ProxyHub is a fork of [easyatm/vscode-extension-CLIProxyCopilot](https://github.com/easyatm/vscode-extension-CLIProxyCopilot).

ProxyHub registers a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) server, or any OpenAI-compatible endpoint, as a VS Code **Language Model Chat Provider**. The models it serves (Claude, GPT, Gemini, Grok, Kimi and others) appear in the Copilot Chat model picker and work in Ask, Edit and Agent mode. Because CLIProxyAPI uses your existing OAuth subscriptions, you don't need separate API keys for each provider.

![Language Models](./resources/language_models.png)

## Features

- **Model discovery from the CLIProxyAPI catalog.** ProxyHub reads `/v1/models?client_version=...` to get display names, context windows, output limits, image support and reasoning levels. With a plain OpenAI-compatible server, it guesses these from the model name instead.
- **Agent mode.** Tool calls and tool results are sent back to the server in OpenAI format, so multi-step tool use works. The `toolMode: Required` option is mapped to `tool_choice`.
- **Images.** Image attachments and images returned by tools are sent to vision models.
- **Reasoning.** `reasoning_content` is shown as thinking in chat when your VS Code version supports it. You can choose a `reasoning_effort` in settings.
- **Streaming with an inactivity timeout.** Long responses are not cut off as long as data keeps arriving.
- **API key kept in secure storage.** The key is stored in VS Code's SecretStorage (OS keychain), not in `settings.json`.
- **Token limit overrides.** You can override the token limits for each model with wildcard rules.
- English and Simplified Chinese UI.

## Requirements

- VS Code 1.106 or newer, with GitHub Copilot Chat.
- A running CLIProxyAPI server (default `http://localhost:8317`) or another OpenAI-compatible `/v1/chat/completions` endpoint.
- Copilot Business/Enterprise: your admin must allow the **Bring Your Own Language Model Key** policy.

## Quick start

1. Install the extension.
2. Run **ProxyHub: Configure Server URL and API Key**. Enter the server URL, then the API key (leave it empty if the server has none). ProxyHub tests the connection and reports how many models it found.
3. Open Copilot Chat, open the model picker, and choose a ProxyHub model.

## Settings

| Setting | Description |
|---|---|
| `proxyhub.serverUrl` | Server URL, e.g. `http://localhost:8317`. A trailing `/v1` is ignored. |
| `proxyhub.requestTimeout` | Seconds without receiving data before a request is aborted (default 120). |
| `proxyhub.reasoningEffort` | `reasoning_effort` to send (`low`, `medium`, `high`, ...). Empty uses the server default. Only sent to models whose catalog lists that level. |
| `proxyhub.customTokenLimits` | Ordered token limit overrides. The first matching rule wins. |

The API key is set with the configure command and stored securely. A key left in the old `proxyhub.apiKey` setting is moved to secure storage automatically and removed from settings. To remove a saved key, run the configure command and enter a single space as the key.

### Custom token limits

```json
"proxyhub.customTokenLimits": [
  { "pattern": "gpt-6*", "maxInputTokens": "272k", "maxOutputTokens": "128k" },
  { "pattern": "openai::gpt-5*", "maxInputTokens": "1m", "maxOutputTokens": "64k" },
  { "pattern": "claude-*", "maxInputTokens": "200k", "maxOutputTokens": "64k" }
]
```

- `pattern` is a model ID or `<provider>::<modelId>`, with `*` wildcards. The provider part is matched against `owned_by` when the server reports it. CLIProxyAPI's catalog does not report it, so in that case only the model ID part is matched.
- Limits accept `32000`, `32k`, `1.5m`. If you set only `maxOutputTokens`, the input limit is the model's context window minus that value.

## Logs

Run **ProxyHub: Show Log** to open the output channel. Use **Developer: Set Log Level...** (or the gear in the Output panel) to choose how much detail to show:

- `info`: model list loads
- `debug`: each request and its token usage
- `trace`: tool call names and arguments

## Troubleshooting

- **No models in the picker.** Check that the server is running and that the URL and key are correct. Then run **ProxyHub: Refresh Available Models** and look at **ProxyHub: Show Log**.
- **Wrong context size or image support.** Update CLIProxyAPI so it returns the rich model catalog, or add a `proxyhub.customTokenLimits` rule.
- **HTTP 401.** Re-enter the API key with the configure command.

## Development

```bash
npm install
npm run compile
xvfb-run -a npm test   # unit tests + an end-to-end test through vscode.lm against a fake server
```

Notes on the VS Code provider API and CLIProxyAPI are in [docs/RESEARCH.md](docs/RESEARCH.md).

<details>
<summary>简体中文</summary>

## 简介

ProxyHub 将 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)（或任意 OpenAI 兼容服务）注册为 VS Code 的语言模型提供商。服务提供的模型（Claude、GPT、Gemini、Grok、Kimi 等）会出现在 Copilot Chat 的模型选择器中，并可在 Ask、Edit、Agent 模式下使用。CLIProxyAPI 使用你已有的 OAuth 订阅，无需为每个提供商单独配置 API Key。

## 功能

- 从 CLIProxyAPI 模型目录获取模型名称、上下文窗口、输出上限、图片支持和推理等级；普通 OpenAI 兼容服务则根据模型名称推断。
- 支持 Agent 模式：工具调用和工具结果会回传给服务器。
- 支持图片输入（附件及工具返回的图片）。
- 在 VS Code 支持时，`reasoning_content` 以思考过程显示；可在设置中选择 `reasoning_effort`。
- API Key 保存在安全存储中，而不是 `settings.json`。
- 可按通配符规则自定义各模型的 Token 上限。

## 快速开始

1. 安装扩展。
2. 运行 **ProxyHub: 配置服务器地址和 API Key**，输入服务器地址和 API Key（服务器无密钥时可留空）。保存后会自动测试连接，并显示找到的模型数量。
3. 打开 Copilot Chat，在模型选择器中选择 ProxyHub 的模型。

## 设置

- `proxyhub.serverUrl`：服务器地址。
- `proxyhub.requestTimeout`：在未收到任何数据的情况下等待多少秒后中止请求。
- `proxyhub.reasoningEffort`：随请求发送的 `reasoning_effort`。留空使用服务器默认值。
- `proxyhub.customTokenLimits`：Token 上限覆盖规则（见上方英文示例）。

旧的 `proxyhub.apiKey` 设置中的密钥会自动迁移到安全存储，并从设置中删除。要删除已保存的密钥，请运行配置命令并输入单个空格。

## 日志

运行 **ProxyHub: 显示日志** 查看输出面板，并通过 **Developer: Set Log Level...** 调整日志等级：`debug` 记录每次请求和用量，`trace` 记录工具调用。

</details>

## License

Not yet licensed. The upstream repository does not include a license file.
