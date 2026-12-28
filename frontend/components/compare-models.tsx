"use client";

import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { errorText, type ReplyLength, type ReplyTiming } from "@/lib/api";
import { BrowserModel, supportsBrowserAI, type BrowserPrompt } from "@/lib/browser-ai";
import { browserModels, isBrowserModelId } from "@/lib/browser-models";
import { generateLocally } from "@/lib/local-ollama";
import { FormError, Modal, Spinner } from "./shared";
import { Button } from "./ui/button";
import { Textarea } from "./ui/input";

type Result = { answer: string; error?: string; timing?: ReplyTiming };
export type ComparisonChoice = {
  id: string; prompt: string; answer: string; source: "browser" | "ollama"; model: string; timing: ReplyTiming;
};

export function CompareModels({ installed, length, initial, close, save }: {
  installed: string[]; length: ReplyLength; initial: string; close: () => void; save: (choice: ComparisonChoice) => Promise<void>;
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
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [comparisonId, setComparisonId] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function compare() {
    if (controller.current || saving || !prompt.trim() || prompt.length > 4000 || !second || first === second) return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setSaveError("");
    setComparisonId(crypto.randomUUID());
    setResults([]);
    const prompts: BrowserPrompt[] = [{ role: "user", content: prompt.trim() }];
    const limit = { quick: 128, standard: 512, detailed: 1024 }[length];
    // Run one model at a time so the two runs do not compete for GPU memory.
    for (const id of [first, second]) {
      if (abort.signal.aborted) break;
      const start = performance.now();
      const local = isBrowserModelId(id) ? new BrowserModel(id) : null;
      let answer = "";
      const append = (text: string) => {
        if (answer.length + text.length > 40000) throw new Error("The answer exceeded the workspace limit.");
        answer += text.replaceAll("\0", "");
      };
      setResults((previous) => [...previous, { answer: "" }]);
      let result: Result;
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]);
        let limited: boolean;
        let loadMs = 0;
        if (local) {
          const device = await local.load(signal, () => {}, () => {});
          loadMs = Math.round(performance.now() - start);
          limited = await local.generate(prompts, device === "wasm" ? Math.min(limit, 512) : limit, signal, append);
        } else {
          const reply = await generateLocally(id.slice("ollama:".length), prompts, limit, signal, append);
          limited = reply.limited;
          loadMs = reply.load_ms;
        }
        if (!answer.trim()) throw new Error("The model returned no text.");
        const total = Math.round(performance.now() - start);
        result = { answer, timing: { load_ms: Math.min(loadMs, total), prepare_ms: 0,
          generate_ms: Math.max(0, total - loadMs), limited } };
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

  async function useAnswer(id: string, result: Result) {
    if (!result.timing || saving || running) return;
    setSaving(true);
    setSaveError("");
    try {
      const browser = isBrowserModelId(id);
      await save({ id: comparisonId, prompt: prompt.trim(), answer: result.answer, timing: result.timing,
        source: browser ? "browser" : "ollama", model: browser ? id : id.slice("ollama:".length) });
    } catch (cause) { setSaveError(errorText(cause)); }
    finally { setSaving(false); }
  }

  return <Modal title="Compare models" wide close={() => { if (!saving) close(); }}
    description="Both models receive just this prompt. Times include loading. Choose an answer to save it with the prompt.">
    <form className="editor-form" onSubmit={(event) => { event.preventDefault(); void compare(); }}>
      <div className="comparison-grid">
        {[first, second].map((id, index) => <label key={index}>Model {index + 1}
          <select className="field-input" value={id} disabled={running || saving} onChange={(event) => {
            (index ? setSecond : setFirst)(event.target.value);
            setResults([]);
          }}>
            {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select>
        </label>)}
      </div>
      <label>Prompt<Textarea rows={3} value={prompt} required maxLength={4000} disabled={running || saving}
        onChange={(event) => { setPrompt(event.target.value); setResults([]); }} /></label>
      {prompt.length > 4000 && <FormError value="Shorten the comparison prompt to 4,000 characters or fewer." />}
      {first === second && <small>Choose two different models.</small>}
      <div className="form-actions">
        {running ? <Button type="button" variant="secondary" onClick={() => controller.current?.abort()}>Stop</Button>
          : <Button type="submit" disabled={saving || !prompt.trim() || prompt.length > 4000 || !second || first === second}>Compare</Button>}
      </div>
      <FormError value={saveError} />
      {!!results.length && <div className="comparison-grid">
        {[first, second].map((id, index) => {
          const result = results[index];
          return <article key={id} aria-label={models.find((item) => item.id === id)?.name}>
            <strong>{models.find((item) => item.id === id)?.name}</strong>
            {result?.timing && <small>{((result.timing.load_ms + result.timing.generate_ms) / 1000).toFixed(2)} s
              {result.timing.limited && " · Limit reached"}</small>}
            {result?.error && <FormError value={result.error} />}
            {result?.answer && <div className="markdown-content"><Markdown remarkPlugins={[remarkGfm]}
              components={{ img: ({ alt }) => <span>{alt}</span> }}>{result.answer}</Markdown></div>}
            {result?.timing && <Button type="button" variant="secondary" size="sm" disabled={running || saving}
              onClick={() => void useAnswer(id, result)}>{saving ? "Saving…" : "Use this answer"}</Button>}
            {running && !result?.error && !result?.answer && <Spinner label={result ? "Running…" : "Waiting…"} />}
          </article>;
        })}
      </div>}
    </form>
  </Modal>;
}
