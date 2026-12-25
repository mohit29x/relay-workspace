export const browserModels = {
  "gemma-3-270m": {
    name: "Gemma 3 270M",
    repository: "onnx-community/gemma-3-270m-it-ONNX",
    revision: "2dbbfdb1b59bd034eb959428c6a7da9dd7ea27f0",
    download: "about 325 MB",
    gpuDtype: "q4",
    gpuOnly: false,
  },
  "qwen3-0.6b": {
    name: "Qwen3 0.6B",
    repository: "onnx-community/Qwen3-0.6B-ONNX-OPT",
    revision: "4799e655597b49210adb5c1ebe5b9d3bd04005a0",
    download: "about 360–420 MB",
    gpuDtype: "q4f16",
    gpuOnly: false,
  },
  "qwen2.5-1.5b": {
    name: "Qwen2.5 1.5B",
    repository: "mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    revision: "9bd564b064631febf14deadcac492efb761d60c3",
    download: "about 880 MB",
    webLlmModel: "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    integrity: {
      model_lib: "sha256-FV73NZyFn31kb0xa3FSNd5R12j4xlnAcep1LgoJ1Wag=",
      config: "sha256-faSVQhLT8hqRzD5pPRefYyE/1XNWeWhH9l1/lUeKH54=",
      tokenizer: { "tokenizer.json": "sha256-wDghF+oynN8JcEETL21zWSS2l5JNb2/DlFcT6WzodTk=" },
    },
    gpuOnly: true,
  },
  "qwen2.5-coder-1.5b": {
    name: "Qwen2.5 Coder 1.5B",
    repository: "onnx-community/Qwen2.5-Coder-1.5B-Instruct",
    revision: "774cc908b6c2be23bc4e8d4e401e4f8b8fba7daf",
    download: "about 1.34 GB",
    gpuDtype: "q4f16",
    gpuOnly: true,
  },
} as const;

export type BrowserModelId = keyof typeof browserModels;
export const defaultBrowserModel: BrowserModelId = "gemma-3-270m";

export function isBrowserModelId(value: string | null): value is BrowserModelId {
  return value !== null && Object.hasOwn(browserModels, value);
}
