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
	type ImageContent,
} from "@earendil-works/pi-coding-agent";
import {
	type Api,
	type Context,
	type Message,
	type Model,
	complete,
	type TextContent,
} from "@earendil-works/pi-ai";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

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
	headers: Record<string, string> | undefined,
	signal?: AbortSignal,
): Promise<string> {
	const prompt =
		"Describe this image in detail. Include all visible text, UI elements, code, diagrams, charts, and visual structure. Be thorough and precise.";

	const userMessage: Message = {
		role: "user",
		content: [{ type: "text", text: prompt }, image],
		timestamp: Date.now(),
	};

	const context: Context = {
		systemPrompt:
			"You are an image description assistant. Describe images precisely and thoroughly for someone who cannot see them. Include all text, numbers, labels, colors, layout, and structural details.",
		messages: [userMessage],
		tools: [],
	};

	const result = await complete(visionModel, context, {
		signal,
		apiKey,
		headers,
	});

	const textParts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") {
			textParts.push(block.text);
		}
	}

	return textParts.join("\n") || "[Vision model returned no description]";
}

export default function (pi: ExtensionAPI) {
	let visionProvider: string | undefined;
	let visionModelId: string | undefined;

	// Load config on session start
	pi.on("session_start", async (_event, ctx) => {
		const config = await loadConfig();
		if (config) {
			visionProvider = config.visionProvider;
			visionModelId = config.visionModelId;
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
				// Show available vision models
				const allModels = registry.getAll() as Model<Api>[];
				const visionModels = allModels.filter((m) =>
					m.input.includes("image"),
				);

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

				if (visionModels.length > 0) {
					const modelList = visionModels
						.map((m) => `  ${m.provider}/${m.id} (${m.name})`)
						.join("\n");
					ctx.ui.notify(
						`Available vision models:\n${modelList}`,
						"info",
					);
				} else {
					ctx.ui.notify(
						"No vision-capable models found in registry.",
						"warning",
					);
				}
				return;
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

			// Persist to config file
			await saveConfig({ visionProvider, visionModelId });

			ctx.ui.notify(
				`Vision model set to ${provider}/${modelId} (${model.name})`,
				"info",
			);
			updateStatus(ctx);
		},
	});

	// --- Core image description logic ---
	async function describeImages(
		images: ImageContent[],
		ctx: ExtensionContext,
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
					ctx.signal,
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

		// Describe images and append to text
		const descriptions = await describeImages(event.images, ctx);
		const imageText = descriptions.join("\n\n");

		return {
			action: "transform",
			text: event.text ? `${event.text}\n\n${imageText}` : imageText,
			images: [] as ImageContent[], // Strip images
		};
	});

	// --- Intercept images in before_agent_start (catches extension-injected images) ---
	pi.on("before_agent_start", async (event, ctx) => {
		if (!event.images || event.images.length === 0) {
			return;
		}

		if (isVisionCapable(ctx.model)) {
			return;
		}

		const descriptions = await describeImages(event.images, ctx);
		const imageText = descriptions.join("\n\n");

		// Inject description as a persistent message alongside the stripped images.
		// We can't remove event.images from here, but we inject the description
		// so the non-vision model gets the text content.
		return {
			message: {
				customType: "vision-proxy-prompt-images",
				content: imageText,
				display: false,
			},
		};
	});

	// --- Replace images with text in LLM context (non-destructive) ---
	// The context event fires before each LLM call and gives us a deep copy
	// of messages. We swap ImageContent blocks for text descriptions so the
	// non-vision model gets usable input, while the stored tool results and
	// TUI rendering remain untouched (images still display to the user).
	pi.on("context", async (event, ctx) => {
		if (isVisionCapable(ctx.model)) return;

		let modified = false;

		for (const msg of event.messages) {
			if (msg.role === "toolResult") {
				const images = msg.content.filter(
					(c): c is ImageContent => c.type === "image",
				);
				if (images.length === 0) continue;

				const descriptions = await describeImages(images, ctx);
				const replaced: (TextContent | ImageContent)[] = [];
				let imgIdx = 0;

				for (const block of msg.content) {
					if (block.type === "image") {
						replaced.push({
							type: "text",
							text: descriptions[imgIdx] ?? "[Image description unavailable]",
						});
						imgIdx++;
					} else {
						replaced.push(block);
					}
				}

				msg.content = replaced;
				modified = true;
			}
		}

		if (modified) {
			return { messages: event.messages };
		}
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
				`vision→${visionProvider}/${visionModelId}`,
			);
		} else {
			ctx.ui.setStatus(
				"vision-proxy",
				"no vision model (/vision-model)",
			);
		}
	}
}
