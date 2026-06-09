# pi-vision-proxy

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that proxies images from non-vision-capable models to a selectable vision-capable model.

## Install

```bash
# Global (user-level)
pi install git:github.com/AshesToAgents/pi-vision-proxy

# Project-level (shared with team via .pi/settings.json)
pi install -l git:github.com/AshesToAgents/pi-vision-proxy

# Try without installing
pi -e git:github.com/AshesToAgents/pi-vision-proxy
```

## What's Included

| Type | Name | Description |
|------|------|-------------|
| Extension | — | Intercepts images and proxies them to a vision model for text description |
| Command | `/vision-model` | Set or view the vision model used for image descriptions |

## Usage

### `/vision-model`

Set the vision-capable model used to describe images. Takes a `provider/model-id` argument:

```
/vision-model anthropic/claude-sonnet-4-20250514
/vision-model openai/gpt-4o
```

Run with no arguments to see the current setting and list available vision-capable models:

```
/vision-model
```

The selection persists across session reloads.

### How images are intercepted

The extension handles three image sources:

1. **User-pasted images** — Images attached to the prompt are described and replaced with text before the model sees them
2. **`read` tool image results** — When the `read` tool returns an image file (PNG, JPG, GIF, WebP), the image is replaced with a text description in the tool result
3. **Extension-injected images** — Images from `before_agent_start` (e.g., from other extensions) get text descriptions injected alongside them

### Auto-detection

When the active model declares `image` in its `input` capabilities, the extension does nothing — images pass through unchanged. When the model does not support images, a footer status indicator shows the active vision proxy target.

## How It Works

- Uses `complete()` from `@earendil-works/pi-ai` to call the configured vision model directly with the image and a description prompt
- Checks `model.input` from the model registry to determine vision capability
- `input` event transforms: strips images, appends text descriptions
- `tool_result` event: replaces `ImageContent` blocks with `TextContent` in read results
- `before_agent_start` event: injects descriptions as a persistent message (images are not removable from this event)
- State (selected vision model) is persisted via `appendEntry` and restored on session start

## Requirements

- A vision-capable model must be available in pi's model registry (built-in or configured via `models.json`)
- API key for the vision model's provider must be configured

## License

MIT
