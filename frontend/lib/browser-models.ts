export const browserModels = {
  "gemma-3-270m": {
    name: "Gemma 3 270M",
    repository: "onnx-community/gemma-3-270m-it-ONNX",
    revision: "2dbbfdb1b59bd034eb959428c6a7da9dd7ea27f0",
    download: "about 325 MB",
  },
  "qwen3-0.6b": {
    name: "Qwen3 0.6B",
    repository: "onnx-community/Qwen3-0.6B-ONNX-OPT",
    revision: "4799e655597b49210adb5c1ebe5b9d3bd04005a0",
    download: "about 360–420 MB",
  },
} as const;

export type BrowserModelId = keyof typeof browserModels;
export const defaultBrowserModel: BrowserModelId = "gemma-3-270m";

export function isBrowserModelId(value: string | null): value is BrowserModelId {
  return value !== null && Object.hasOwn(browserModels, value);
}
