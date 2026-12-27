/// <reference lib="webworker" />

import { env, pipeline, TextStreamer } from "@huggingface/transformers";
import type { BrowserDevice, ModelEvent, ModelRequest } from "./browser-ai";
import { browserModels, defaultBrowserModel, isBrowserModelId } from "./browser-models";

const worker = self as unknown as DedicatedWorkerGlobalScope;
const ONNX_RUNTIME_VERSION = "1.31.0-dev.20260914-8d85527a0";
const ONNX_WASM_SRI = {
  mjs: "sha256-xXylYyiHc1OldeUbvKbxhFACfWyb8jB6LLLEE2O03p8=",
  wasm: "sha256-BroFd1PaOEfkwk8C2RqxM0VbCBfGmkSZOppTohRt+eM=",
} as const;
let wasmObjectUrls: { mjs: string; wasm: string } | null = null;

env.allowLocalModels = false;
async function configureCpu() {
  const onnx = env.backends.onnx;
  if (!onnx?.wasm) return;
  onnx.wasm.numThreads = 1;
  onnx.wasm.proxy = false;
  // Gemma's quantized embeddings require the GatherBlockQuantized kernel in the CPU build.
  if (onnx.versions?.web !== ONNX_RUNTIME_VERSION) {
    throw new Error(`Unsupported ONNX runtime version (${onnx.versions?.web ?? "unknown"}).`);
  }
  if (!wasmObjectUrls) {
    const base = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ONNX_RUNTIME_VERSION}/dist/ort-wasm-simd-threaded`;
    const [mjsResponse, wasmResponse] = await Promise.all([
      fetch(`${base}.mjs`, { integrity: ONNX_WASM_SRI.mjs, mode: "cors", credentials: "omit" }),
      fetch(`${base}.wasm`, { integrity: ONNX_WASM_SRI.wasm, mode: "cors", credentials: "omit" }),
    ]);
    if (!mjsResponse.ok || !wasmResponse.ok) throw new Error("Could not download verified ONNX runtime files.");
    const [mjsBlob, wasmBlob] = await Promise.all([mjsResponse.blob(), wasmResponse.blob()]);
    wasmObjectUrls = {
      mjs: URL.createObjectURL(new Blob([mjsBlob], { type: "text/javascript" })),
      wasm: URL.createObjectURL(new Blob([wasmBlob], { type: "application/wasm" })),
    };
  }
  onnx.wasm.wasmPaths = wasmObjectUrls;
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

type GenerateRequest = Extract<ModelRequest, { type: "generate" }>;
let generate: ((request: GenerateRequest) => Promise<boolean>) | undefined;
let modelId = defaultBrowserModel;
function send(event: ModelEvent) {
  worker.postMessage(event);
}

worker.addEventListener("message", async ({ data }: MessageEvent<ModelRequest>) => {
  try {
    if (data.type === "load") {
      if (!isBrowserModelId(data.model)) {
        send({ type: "error", message: "Unsupported browser model selected." });
        return;
      }
      modelId = data.model;
      const model = browserModels[modelId];
      const device = await selectDevice(data.preferGpu);
      if (device === "wasm" && model.gpuOnly) {
        send({ type: "error", message: `${model.name} needs WebGPU. Choose Gemma or Qwen3 to run on the CPU.` });
        return;
      }
      send({ type: "device", device });
      if ("webLlmModel" in model) {
        const { CreateMLCEngine, prebuiltAppConfig } = await import("@mlc-ai/web-llm");
        const compiled = prebuiltAppConfig.model_list.find(({ model_id }) => model_id === model.webLlmModel);
        if (!compiled) throw new Error("The browser runtime is missing this model.");
        const engine = await CreateMLCEngine(model.webLlmModel, {
          appConfig: { model_list: [{
            ...compiled,
            model: `https://huggingface.co/${model.repository}/resolve/${model.revision}/`,
            integrity: model.integrity,
          }] },
          initProgressCallback: ({ progress }) => {
            send({ type: "progress", percent: Math.max(0, Math.min(100, Math.round(progress * 100))) });
          },
        });
        generate = async ({ prompts, maxOutputTokens }) => {
          const stream = await engine.chat.completions.create({
            model: model.webLlmModel, messages: prompts, max_tokens: maxOutputTokens, temperature: 0, stream: true,
          });
          let reachedLimit = false;
          for await (const chunk of stream) {
            if (chunk.choices[0]?.finish_reason === "length") reachedLimit = true;
            const text = chunk.choices[0]?.delta.content;
            if (text) send({ type: "delta", text });
          }
          return reachedLimit;
        };
        send({ type: "ready" });
        return;
      }
      if (device === "wasm") await configureCpu();
      const dtype = device === "webgpu" ? model.gpuDtype : "q4";
      const weights = model.gpuOnly ? `model_${dtype}.onnx` : `model_${dtype}.onnx_data`;
      const loaded = await pipeline("text-generation", model.repository, {
        device,
        dtype,
        revision: model.revision,
        progress_callback: (progress) => {
          if (progress.status === "progress" && progress.file.endsWith(weights)) {
            send({ type: "progress", percent: Math.max(0, Math.min(100, Math.round(progress.progress))) });
          }
        },
      });
      // Compile the GPU kernels before accepting a chat so initialization failures can fall back to the CPU.
      if (device === "webgpu") await loaded("Hello", { max_new_tokens: 1, do_sample: false });
      generate = async ({ prompts, maxOutputTokens }) => {
        let generated = 0;
        await loaded(prompts, {
          max_new_tokens: maxOutputTokens,
          do_sample: false,
          ...(modelId === "qwen3-0.6b" && { tokenizer_encode_kwargs: { enable_thinking: false } }),
          streamer: new TextStreamer(loaded.tokenizer, {
            skip_prompt: true,
            skip_special_tokens: true,
            token_callback_function: (tokens) => { generated += tokens.length; },
            callback_function: (text) => send({ type: "delta", text }),
          }),
        });
        return generated >= maxOutputTokens;
      };
      send({ type: "ready" });
      return;
    }

    if (!generate) throw new Error("The model is not loaded.");
    const reachedLimit = await generate(data);
    send({ type: "done", reachedLimit });
  } catch (error) {
    console.error("Browser AI", error);
    const { name } = browserModels[modelId];
    send({ type: "error", message: data.type === "load"
      ? `The browser could not load ${name}. Check the connection and available browser storage, then try again.`
      : `${name} could not generate a response in this browser.` });
  }
});
