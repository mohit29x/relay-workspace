/// <reference lib="webworker" />

import { env, pipeline, TextStreamer, type TextGenerationPipeline } from "@huggingface/transformers";
import type { ModelEvent, ModelRequest } from "./browser-ai";

const worker = self as unknown as DedicatedWorkerGlobalScope;
const modelId = "onnx-community/gemma-3-270m-it-ONNX";
const revision = "2dbbfdb1b59bd034eb959428c6a7da9dd7ea27f0";

env.allowLocalModels = false;
const onnx = env.backends.onnx;
if (onnx?.wasm) {
  onnx.wasm.numThreads = 1;
  onnx.wasm.proxy = false;
  // Gemma's quantized embeddings require the GatherBlockQuantized kernel in the CPU build.
  if (onnx.versions?.web) {
    const runtime = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${onnx.versions.web}/dist/ort-wasm-simd-threaded`;
    onnx.wasm.wasmPaths = { mjs: `${runtime}.mjs`, wasm: `${runtime}.wasm` };
  }
}

let generator: TextGenerationPipeline | undefined;
function send(event: ModelEvent) {
  worker.postMessage(event);
}

worker.addEventListener("message", async ({ data }: MessageEvent<ModelRequest>) => {
  try {
    if (data.type === "load") {
      generator ??= await pipeline("text-generation", modelId, {
        device: "wasm",
        dtype: "q4",
        revision,
        progress_callback: (progress) => {
          if (progress.status === "progress" && progress.file.endsWith(".onnx_data")) {
            send({ type: "progress", percent: Math.max(0, Math.min(100, Math.round(progress.progress))) });
          }
        },
      });
      send({ type: "ready" });
      return;
    }

    if (!generator) throw new Error("The model is not loaded.");
    await generator(data.prompts, {
      max_new_tokens: 256,
      do_sample: false,
      streamer: new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (text) => send({ type: "delta", text }),
      }),
    });
    send({ type: "done" });
  } catch (error) {
    console.error("Browser AI", error);
    send({ type: "error", message: data.type === "load"
      ? "The browser could not load Gemma. Check the connection and available browser storage, then try again."
      : "Gemma could not generate a response in this browser." });
  }
});
