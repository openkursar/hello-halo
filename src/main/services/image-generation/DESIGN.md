# Image generation

The agent owns the optional MCP tool and loads `runImageRequest` on demand, independently of the chat model and engine. It has no system prompt, background probe or separate agent. Keep SVG, code rendering and other creative tools independent.

The tool captures the selected route and active turn before loading the service. Recheck the route after asynchronous preparation and before upload; a different account, gateway, key or model must never receive a pending request. Attachment indexes belong to one unambiguous input. Overlapping image messages invalidate those indexes rather than guessing which original to send. A generated image is an ordinary workspace file: editing takes its actual path, including after session recreation. A user requesting another destination can have the agent copy the result with its existing file permissions. The image service itself cannot write to arbitrary paths.

`request.ts` loads on use. AI sources owns the configured default, credential refresh and account identity. No image call falls back to another account or retries an uncertain result. Provider adapters own request formats and bounded response decoding, not file access or model selection. Add new protocols there and declare their settings in AI sources. Return only safe `ImageProviderError` messages: provider bodies can include credentials or prompt data.

`files.ts` publishes a unique file in `generated-images` after checking its container. The tool returns text with a Markdown reference, never the image payload. Remote clients use authenticated artifact access for generated files; unrelated local Markdown paths remain text-only there.
