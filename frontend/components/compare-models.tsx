"use client";

import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { errorText, type ReplyLength } from "@/lib/api";
import { BrowserModel, supportsBrowserAI, type BrowserPrompt } from "@/lib/browser-ai";
import { browserModels, isBrowserModelId } from "@/lib/browser-models";
import { generateLocally } from "@/lib/local-ollama";
import { FormError, Modal, Spinner } from "./shared";
import { Button } from "./ui/button";
import { Textarea } from "./ui/input";

type Result = { answer: string; error?: string; seconds?: number; limited?: boolean };

export function CompareModels({ installed, length, initial, close }: {
  installed: string[]; length: ReplyLength; initial: string; close: () => void;
}) {
  const [hasWebGpu, setHasWebGpu] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    const gpu = (navigator as Navigator & {
      gpu?: { requestAdapter(options: { powerPreference: "high-performance" }): Promise<{ info?: { isFallbackAdapter?: boolean } } | null> };
    }).gpu;
    if (!gpu) { setHasWebGpu(false); return; }
    void gpu.requestAdapter({ powerPreference: "high-performance" })
      .then((adapter) => { if (active) setHasWebGpu(Boolean(adapter && !adapter.info?.isFallbackAdapter)); })
      .catch(() => { if (active) setHasWebGpu(false); });
    return () => { active = false; };
  }, []);
  const models = [
    ...installed.map((name) => ({ id: `ollama:${name}`, name })),
    ...Object.entries(browserModels)
      .filter(([, model]) => supportsBrowserAI() && (!model.gpuOnly || hasWebGpu === true))
      .map(([id, model]) => ({ id, name: model.name })),
  ];
  const [first, setFirst] = useState(models[0]?.id || "");
  const [second, setSecond] = useState(models[1]?.id || "");
  const [prompt, setPrompt] = useState(initial);
  const [results, setResults] = useState<Result[]>([]);
  const [running, setRunning] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function compare() {
    if (controller.current || !prompt.trim() || !second || first === second) return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setResults([]);
    const prompts: BrowserPrompt[] = [{ role: "user", content: prompt.trim() }];
    const limit = { quick: 128, standard: 512, detailed: 1024 }[length];
    // Run one model at a time so the two runs do not compete for GPU memory.
    for (const id of [first, second]) {
      if (abort.signal.aborted) break;
      const start = performance.now();
      const local = isBrowserModelId(id) ? new BrowserModel(id) : null;
      let answer = "";
      const append = (text: string) => { answer += text; };
      setResults((previous) => [...previous, { answer: "" }]);
      let result: Result;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]);
        let limited: boolean;
        if (local) {
          const device = await local.load(signal, () => {}, () => {});
          limited = await local.generate(prompts, device === "wasm" ? Math.min(limit, 512) : limit, signal, append);
        } else {
          const reply = await generateLocally(id.slice("ollama:".length), prompts, limit, signal, append);
          limited = reply.limited;
        }
        if (!answer.trim()) throw new Error("The model returned no text.");
        result = { answer, limited, seconds: (performance.now() - start) / 1000 };
      } catch (cause) {
        result = { answer, error: abort.signal.aborted ? "Stopped." : errorText(cause) };
      } finally {
        local?.close();
      }
      setResults((previous) => [...previous.slice(0, -1), result]);
    }
    controller.current = null;
    setRunning(false);
  }

  return <Modal title="Compare models" wide close={close}
    description="Both models receive just this prompt. Times include loading. Comparisons stay in this dialog.">
    <form className="editor-form" onSubmit={(event) => { event.preventDefault(); void compare(); }}>
      <div className="comparison-grid">
        {[first, second].map((id, index) => <label key={index}>Model {index + 1}
          <select className="field-input" value={id} disabled={running} onChange={(event) => {
            (index ? setSecond : setFirst)(event.target.value);
            setResults([]);
          }}>
            {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select>
        </label>)}
      </div>
      <label>Prompt<Textarea rows={3} value={prompt} required maxLength={4000} disabled={running}
        onChange={(event) => { setPrompt(event.target.value); setResults([]); }} /></label>
      {first === second && <small>Choose two different models.</small>}
      <div className="form-actions">
        {running ? <Button type="button" variant="secondary" onClick={() => controller.current?.abort()}>Stop</Button>
          : <Button type="submit" disabled={!prompt.trim() || !second || first === second}>Compare</Button>}
      </div>
      {!!results.length && <div className="comparison-grid">
        {[first, second].map((id, index) => {
          const result = results[index];
          return <article key={id} aria-label={models.find((item) => item.id === id)?.name}>
            <strong>{models.find((item) => item.id === id)?.name}</strong>
            {result?.seconds !== undefined && <small>{result.seconds.toFixed(2)} s{result.limited && " · Limit reached"}</small>}
            {result?.error && <FormError value={result.error} />}
            {result?.answer && <div className="markdown-content"><Markdown remarkPlugins={[remarkGfm]}
              components={{ img: ({ alt }) => <span>{alt}</span> }}>{result.answer}</Markdown></div>}
            {running && !result?.error && !result?.answer && <Spinner label={result ? "Running…" : "Waiting…"} />}
          </article>;
        })}
      </div>}
    </form>
  </Modal>;
}
