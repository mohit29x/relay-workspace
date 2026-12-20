/// <reference lib="webworker" />

import { env, pipeline, TextStreamer, type TextGenerationPipeline } from "@huggingface/transformers";
import type { BrowserDevice, ModelEvent, ModelRequest } from "./browser-ai";
import { browserModels, defaultBrowserModel } from "./browser-models";

const worker = self as unknown as DedicatedWorkerGlobalScope;

env.allowLocalModels = false;
function configureCpu() {
  const onnx = env.backends.onnx;
  if (!onnx?.wasm) return;
  onnx.wasm.numThreads = 1;
  onnx.wasm.proxy = false;
  // Gemma's quantized embeddings require the GatherBlockQuantized kernel in the CPU build.
  if (onnx.versions?.web) {
    const runtime = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${onnx.versions.web}/dist/ort-wasm-simd-threaded`;
    onnx.wasm.wasmPaths = { mjs: `${runtime}.mjs`, wasm: `${runtime}.wasm` };
  }
}

type GpuNavigator = WorkerNavigator & {
  gpu?: {
    requestAdapter(options: { powerPreference: "high-performance" }):
      Promise<{ info?: { isFallbackAdapter?: boolean } } | null>;
  };
};

async function selectDevice(preferGpu: boolean): Promise<BrowserDevice> {
  if (preferGpu) {
    const gpu = (worker.navigator as GpuNavigator).gpu;
    const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (adapter && !adapter.info?.isFallbackAdapter) return "webgpu";
  }
  return "wasm";
}

let generator: TextGenerationPipeline | undefined;
let modelId = defaultBrowserModel;
function send(event: ModelEvent) {
  worker.postMessage(event);
}

worker.addEventListener("message", async ({ data }: MessageEvent<ModelRequest>) => {
  try {
    if (data.type === "load") {
      modelId = data.model;
      const model = browserModels[modelId];
      const device = await selectDevice(data.preferGpu);
      send({ type: "device", device });
      if (device === "wasm") configureCpu();
      const loaded = await pipeline("text-generation", model.repository, {
        device,
        dtype: modelId === "qwen3-0.6b" && device === "webgpu" ? "q4f16" : "q4",
        revision: model.revision,
        progress_callback: (progress) => {
          if (progress.status === "progress" && progress.file.endsWith(".onnx_data")) {
            send({ type: "progress", percent: Math.max(0, Math.min(100, Math.round(progress.progress))) });
          }
        },
      });
      // Compile the GPU kernels before accepting a chat so initialization failures can fall back to the CPU.
      if (device === "webgpu") await loaded("Hello", { max_new_tokens: 1, do_sample: false });
      generator = loaded;
      send({ type: "ready" });
      return;
    }

    if (!generator) throw new Error("The model is not loaded.");
    await generator(data.prompts, {
      max_new_tokens: data.maxOutputTokens,
      do_sample: false,
      ...(modelId === "qwen3-0.6b" && { tokenizer_encode_kwargs: { enable_thinking: false } }),
      streamer: new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (text) => send({ type: "delta", text }),
      }),
    });
    send({ type: "done" });
  } catch (error) {
    console.error("Browser AI", error);
    const { name } = browserModels[modelId];
    send({ type: "error", message: data.type === "load"
      ? `The browser could not load ${name}. Check the connection and available browser storage, then try again.`
      : `${name} could not generate a response in this browser.` });
  }
});
