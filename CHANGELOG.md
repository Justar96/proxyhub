# Change Log

All notable changes to the "proxyhub" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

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

- Initial release