/**
 * pi-vision-proxy — Proxies images from non-vision models to a vision-capable model.
 *
 * When the active model cannot process images, this extension:
 *   1. Intercepts images pasted into the prompt (via `input`)
 *   2. Intercepts images from before_agent_start (extension-injected images)
 *   3. Intercepts images returned by the `read` tool (via `tool_result`)
 *   4. Sends each image to a user-configured vision model for description
 *   5. Replaces the image with the text description
 *
 * Configure the vision model with: /vision-model <provider>/<model-id>
 */

import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isReadToolResult,
} from "@earendil-works/pi-coding-agent";
import {
	type Api,
	type Context,
	type ImageContent,
	type Message,
	type Model,
	type ProviderHeaders,
	type TextContent,
	type Usage,
} from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

const CONFIG_PATH = join(getAgentDir(), "vision-proxy.json");

interface VisionProxyConfig {
	visionProvider: string;
	visionModelId: string;
}

async function loadConfig(): Promise<VisionProxyConfig | undefined> {
	try {
		const raw = await readFile(CONFIG_PATH, "utf-8");
		return JSON.parse(raw) as VisionProxyConfig;
	} catch {
		return undefined;
	}
}

async function saveConfig(config: VisionProxyConfig): Promise<void> {
	await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

function isVisionCapable(model: Model<Api> | undefined): boolean {
	if (!model) return false;
	return model.input.includes("image");
}

async function describeImage(
	image: ImageContent,
	visionModel: Model<Api>,
	apiKey: string | undefined,
	headers: ProviderHeaders | undefined,
	contextInfo: string | undefined,
	signal?: AbortSignal,
	onUsage?: (report: { provider: string; model: string; usage: Usage }) => void,
): Promise<string> {
	const contextSection = contextInfo
		? `\n\nContext (why this image is being examined):\n${contextInfo}`
		: "";

	const prompt = `Describe this image in detail. Include all visible text, UI elements, code, diagrams, charts, and visual structure. Be thorough and precise.${contextSection}`;

	const userMessage: Message = {
		role: "user",
		content: [{ type: "text", text: prompt }, image],
		timestamp: Date.now(),
	};

	const context: Context = {
		systemPrompt:
			"You are an image description assistant. Describe images precisely and thoroughly for someone who cannot see them. Include all text, numbers, labels, colors, layout, and structural details. If context is provided about why the image is being examined, focus your description on what is relevant to that context.",
		messages: [userMessage],
		tools: [],
	};

	const result = await complete(visionModel, context, {
		signal,
		apiKey,
		headers,
	});

	if (result.usage) {
		onUsage?.({ provider: result.provider, model: result.model, usage: result.usage });
	}

	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") {
			textParts.push(block.text);
		}
	}

	return textParts.join("\n") || "[Vision model returned no description]";
}

const MEDIA_TYPE_MAP: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

async function readImageFile(filePath: string): Promise<ImageContent> {
	const buf = await readFile(filePath);
	const ext = extname(filePath).toLowerCase();
	const mimeType = MEDIA_TYPE_MAP[ext] ?? "image/png";
	// pi's ImageContent is the flat shape ({ type, data, mimeType }); pi-ai
	// converts it to provider-specific formats (e.g. Anthropic's nested
	// `source` object) when serializing the request.
	return { type: "image", data: buf.toString("base64"), mimeType };
}

export default function (pi: ExtensionAPI) {
	let visionProvider: string | undefined;
	let visionModelId: string | undefined;

	let toolRegistered = false;

	// Report vision-model usage both ways: the shared "model:usage" event (the
	// cross-extension contract pi-token-tracker consumes) and pi.appendUsage
	// (pi 1.8.0+), so the session's footer cost and /session stats count it.
	function reportVisionUsage(
		report: { provider: string; model: string; usage: Usage },
		note: string,
	): void {
		pi.events.emit("model:usage", {
			provider: report.provider,
			model: report.model,
			input: report.usage.input,
			output: report.usage.output,
			cacheRead: report.usage.cacheRead,
			cacheWrite: report.usage.cacheWrite,
		});
		try {
			pi.appendUsage({
				kind: "vision-proxy",
				provider: report.provider,
				model: report.model,
				usage: report.usage,
				note,
			});
		} catch {
			// Session usage stats unavailable; vision usage stays uncounted.
		}
	}

	function maybeRegisterTool() {
		if (toolRegistered || !visionProvider || !visionModelId) return;
		toolRegistered = true;

		pi.registerTool({
			name: "vision_proxy",
			label: "Vision Proxy",
			description:
				"Send an image to a vision-capable model with a prompt. Use this when the current model cannot see images. Accepts a file path.",
			promptSnippet: "Describe or analyze an image using a vision model",
			promptGuidelines: [
				"Use vision_proxy when you need to analyze an image and the current model does not support vision (image input).",
			],
			parameters: Type.Object({
				image: Type.String({
					description: "Path to an image file",
				}),
				prompt: Type.String({
					description: "The question or instruction about the image",
				}),
			}),

			async execute(toolCallId, params, signal, onUpdate, ctx) {
				onUpdate?.({ content: [{ type: "text", text: "Reading image..." }], details: {} });

				let image: ImageContent;
				try {
					image = await readImageFile(params.image);
				} catch (err: any) {
					return {
						content: [{ type: "text", text: `Failed to read image file: ${err.message}` }],
						details: {},
						isError: true,
					};
				}

				if (!visionProvider || !visionModelId) {
					return {
						content: [{ type: "text", text: "No vision model configured. Use /vision-model to set one." }],
						details: {},
						isError: true,
					};
				}

				const visionModel = ctx.modelRegistry.find(visionProvider, visionModelId);
				if (!visionModel) {
					return {
						content: [{ type: "text", text: `Vision model ${visionProvider}/${visionModelId} not found. Use /vision-model to reconfigure.` }],
						details: {},
						isError: true,
					};
				}

				const auth = await ctx.modelRegistry.getApiKeyAndHeaders(visionModel);
				if (!auth.ok) {
					return {
						content: [{ type: "text", text: `No API key for ${visionProvider}/${visionModelId}. Run /login or set the API key.` }],
						details: {},
						isError: true,
					};
				}

				onUpdate?.({ content: [{ type: "text", text: `Analyzing image with ${visionProvider}/${visionModelId}...` }], details: {} });

				try {
					const userMessage: Message = {
						role: "user",
						content: [{ type: "text", text: params.prompt }, image],
						timestamp: Date.now(),
					};

					const visionContext: Context = {
						systemPrompt:
							"You are an image analysis assistant. Answer the user's question about the image precisely and thoroughly. Include all relevant visual details: text, numbers, labels, colors, layout, and structural elements.",
						messages: [userMessage],
						tools: [],
					};

					const result = await complete(visionModel, visionContext, {
						signal,
						apiKey: auth.apiKey,
						headers: auth.headers,
					});

					if (result.usage) {
						reportVisionUsage(
							{ provider: result.provider, model: result.model, usage: result.usage },
							"vision_proxy tool",
						);
					}

					const textParts: string[] = [];
					for (const block of result.content) {
						if (block.type === "text") {
							textParts.push(block.text);
						}
					}

					return {
						content: [{ type: "text", text: textParts.join("\n") || "[Vision model returned no response]" }],
						details: { model: `${visionProvider}/${visionModelId}` },
					};
				} catch (err: any) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text", text: `Vision proxy error: ${msg}` }],
						details: {},
						isError: true,
					};
				}
			},
		});
	}

	// Load config on session start
	pi.on("session_start", async (_event, ctx) => {
		const config = await loadConfig();
		if (config) {
			visionProvider = config.visionProvider;
			visionModelId = config.visionModelId;
			maybeRegisterTool();
		}
		updateStatus(ctx);
	});

	// --- /vision-model command ---
	pi.registerCommand("vision-model", {
		description: "Set the vision model for image proxy (provider/model-id)",

		handler: async (args, ctx) => {
			const registry = ctx.modelRegistry;

			// Show current config if no args
			if (!args.trim()) {
				const availableModels = (registry.getAvailable() as Model<Api>[]).filter((m) =>
					m.input.includes("image"),
				);
				const modelStrings = Array.from(
					new Set(availableModels.map((m) => `${m.provider}/${m.id}`)),
				).sort();

				if (ctx.hasUI && modelStrings.length > 0) {
					const current = visionProvider && visionModelId
						? `${visionProvider}/${visionModelId}`
						: undefined;
					const selected = await ctx.ui.select(
						current
							? `Select vision model (current: ${current})`
							: "Select vision model",
						modelStrings,
					);
					if (!selected) {
						ctx.ui.notify("Canceled vision model selection.", "warning");
						return;
					}
					// Re-run handler with the selected model as args
					args = selected;
				} else {
					// Non-interactive fallback
					if (visionProvider && visionModelId) {
						const current = registry.find(visionProvider, visionModelId);
						ctx.ui.notify(
							`Vision model: ${visionProvider}/${visionModelId}${current ? ` (${current.name})` : " (not found)"}`,
							"info",
						);
					} else {
						ctx.ui.notify(
							"No vision model configured. Usage: /vision-model <provider>/<model-id>",
							"warning",
						);
					}
					if (modelStrings.length > 0) {
						ctx.ui.notify(
							`Available vision models:\n${modelStrings.map((m) => `  ${m}`).join("\n")}`,
							"info",
						);
					} else {
						ctx.ui.notify(
							"No configured vision-capable models found.",
							"warning",
						);
					}
					return;
				}
			}

			// Parse provider/model from args
			const slashIdx = args.indexOf("/");
			if (slashIdx === -1) {
				ctx.ui.notify(
					"Format: /vision-model <provider>/<model-id>",
					"error",
				);
				return;
			}

			const provider = args.slice(0, slashIdx).trim();
			const modelId = args.slice(slashIdx + 1).trim();

			if (!provider || !modelId) {
				ctx.ui.notify(
					"Format: /vision-model <provider>/<model-id>",
					"error",
				);
				return;
			}

			const model = registry.find(provider, modelId);
			if (!model) {
				ctx.ui.notify(
					`Model not found: ${provider}/${modelId}`,
					"error",
				);
				return;
			}

			if (!model.input.includes("image")) {
				ctx.ui.notify(
					`Warning: ${provider}/${modelId} does not declare image input. It may still work if the model accepts images.`,
					"warning",
				);
			}

			visionProvider = provider;
			visionModelId = modelId;

			maybeRegisterTool();

			// Persist to config file
			await saveConfig({ visionProvider, visionModelId });

			ctx.ui.notify(
				`Vision model set to ${provider}/${modelId} (${model.name})`,
				"info",
			);
			updateStatus(ctx);
		},
	});

	// --- Gather context from recent session history ---
	function gatherToolResultContext(ctx: ExtensionContext, toolInput: Record<string, unknown>): string {
		const parts: string[] = [];

		const filePath = toolInput.path as string | undefined;
		if (filePath) {
			parts.push(`File read: ${filePath}`);
		}

		// Walk entries in reverse to find the most recent user prompt and assistant message
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message") continue;
			const msg = entry.message;

			if (msg.role === "assistant" && parts.length < 3) {
				const text = msg.content
					.filter((b: any) => b.type === "text")
					.map((b: any) => b.text)
					.join("\n")
					.slice(0, 500);
				if (text) parts.push(`Assistant requested this read:\n${text}`);
				continue;
			}

			if (msg.role === "user") {
				const text = typeof msg.content === "string" ? msg.content : "";
				if (text) parts.push(`User's request: ${text.slice(0, 300)}`);
				break; // Stop at the most recent user message
			}
		}

		return parts.join("\n\n");
	}

	// --- Core image description logic ---
	async function describeImages(
		images: ImageContent[],
		ctx: ExtensionContext,
		contextInfo?: string,
	): Promise<string[]> {
		if (!visionProvider || !visionModelId) {
			return images.map(
				() =>
					"[Image present but no vision model configured. Use /vision-model to set one.]",
			);
		}

		const visionModel = ctx.modelRegistry.find(
			visionProvider,
			visionModelId,
		);
		if (!visionModel) {
			return images.map(
				() =>
					`[Vision model ${visionProvider}/${visionModelId} not found. Use /vision-model to reconfigure.]`,
			);
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(visionModel);
		if (!auth.ok) {
			return images.map(
				() =>
					`[No API key for ${visionProvider}/${visionModelId}. Run /login or set the API key.]`,
			);
		}

		const descriptions: string[] = [];
		for (const image of images) {
			try {
					const desc = await describeImage(
					image,
					visionModel,
					auth.apiKey,
					auth.headers,
					contextInfo,
					ctx.signal,
					(report) => reportVisionUsage(report, "image description"),
				);
				descriptions.push(`[Image description: ${desc}]`);
			} catch (err: any) {
				const msg = err instanceof Error ? err.message : String(err);
				descriptions.push(`[Failed to describe image: ${msg}]`);
			}
		}
		return descriptions;
	}

	// --- Intercept images in user input ---
	pi.on("input", async (event, ctx) => {
		if (!event.images || event.images.length === 0) {
			return { action: "continue" };
		}

		// Skip if current model is vision-capable
		if (isVisionCapable(ctx.model)) {
			return { action: "continue" };
		}

		// Describe images with the user's prompt as context
		const descriptions = await describeImages(event.images, ctx, event.text || undefined);
		const imageText = descriptions.join("\n\n");

		return {
			action: "transform",
			text: event.text ? `${event.text}\n\n${imageText}` : imageText,
			images: [] as ImageContent[], // Strip images
		};
	});

	// --- Intercept images in before_agent_start (catches extension-injected images) ---
	pi.on("before_agent_start", async (event, ctx) => {
		// Images ride the "user" variant; custom-triggered runs carry a message
		// instead and have no top-level images field.
		if (event.messageType !== "user") return;
		if (!event.images || event.images.length === 0) {
			return;
		}

		if (isVisionCapable(ctx.model)) {
			return;
		}

		const descriptions = await describeImages(event.images, ctx, event.prompt || undefined);
		const imageText = descriptions.join("\n\n");

		return {
			message: {
				customType: "vision-proxy-prompt-images",
				content: imageText,
				display: false,
			},
		};
	});

	// --- Add text descriptions to read tool results containing images ---
	pi.on("tool_result", async (event, ctx) => {
		if (!isReadToolResult(event)) return;
		if (isVisionCapable(ctx.model)) return;
		if (!visionProvider || !visionModelId) return;

		const images = event.content.filter(
			(c): c is ImageContent => c.type === "image",
		);
		if (images.length === 0) return;

		const contextInfo = gatherToolResultContext(ctx, event.input);
		const descriptions = await describeImages(images, ctx, contextInfo);

		// Replace images with text descriptions
		const newContent: (TextContent | ImageContent)[] = [];
		let imgIdx = 0;
		for (const block of event.content) {
			if (block.type === "image") {
				newContent.push({
					type: "text",
					text: descriptions[imgIdx] ?? "[Image description unavailable]",
				});
				imgIdx++;
			} else {
				newContent.push(block);
			}
		}

		// Add note that proxy provided descriptions
		newContent.push({
			type: "text",
			text: "[vision-proxy: image replaced with description from configured vision model]",
		});

		return { content: newContent };
	});

	// --- Status indicator ---
	pi.on("model_select", async (_event, ctx) => {
		updateStatus(ctx);
	});

	function updateStatus(ctx: ExtensionContext) {
		if (isVisionCapable(ctx.model)) {
			ctx.ui.setStatus("vision-proxy", undefined);
		} else if (visionProvider && visionModelId) {
			ctx.ui.setStatus(
				"vision-proxy",
				`${ctx.ui.theme.fg("dim", "[VisionProxy]")} ${visionProvider}/${visionModelId}`,
			);
		} else {
			ctx.ui.setStatus(
				"vision-proxy",
				"no vision model (/vision-model)",
			);
		}
	}
}
