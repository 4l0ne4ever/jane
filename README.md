# Jane — Local AI Desktop App

Jane is an open-source, privacy-first fork of [Jan](https://github.com/janhq/jan) designed for both non-technical and technical users. Download and run local LLMs with full control, zero telemetry, and hardware-aware model guidance.

## Features

- **Device Fit & Live Memory Estimates**: Automatic tok/s, RAM/VRAM, and disk estimates based on your machine's real hardware and measured bandwidth.
- **Built-in & External Engines**: Built-in **llama.cpp** and **MLX** (Apple Silicon), plus first-class integration with **Ollama**, **LM Studio**, and **Hugging Face CLI** from the Engines page.
- **Hub & My Models**: Search the curated catalog, Hugging Face GGUF/MLX repos, and Ollama Library; manage all downloaded models across engines in one place.
- **Cloud & MCP Support**: Connect to OpenAI, Anthropic, OpenRouter, Mistral, Groq, and MCP servers.
- **Privacy First**: Runs locally with isolated `Jane` data & keyring namespaces and no analytics/telemetry.
- **English & Vietnamese UI**: Full Vietnamese translation alongside English and community locales.

## Download

Download installers for macOS (Apple Silicon / Universal), Windows x64, and Linux x64 (`.deb` / `.AppImage`) from [GitHub Releases](https://github.com/4l0ne4ever/jane/releases).

## Build from Source

### Prerequisites

- Node.js ≥ 20.0.0
- Yarn ≥ 4.5.3 (`corepack enable`)
- Make ≥ 3.81
- Rust (for Tauri)
- (macOS Apple Silicon only) MetalToolchain: `xcodebuild -downloadComponent MetalToolchain`

### Quick Start

```bash
git clone https://github.com/4l0ne4ever/jane
cd jane
make dev
```

Available make targets:
- `make dev` — Full development setup and launch
- `make build` — Production build
- `make test` — Run tests and linting
- `make clean` — Clean build artifacts

## License

Apache 2.0

## Acknowledgements

Jane builds on [Jan](https://github.com/janhq/jan), [llama.cpp](https://github.com/ggerganov/llama.cpp), [MLX](https://github.com/ml-explore/mlx), and [Tauri](https://tauri.app/).
