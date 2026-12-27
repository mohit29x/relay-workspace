"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Cable, Plus, Trash2 } from "lucide-react";
import {
  api, errorText, type Category, type Memory, type MemoryInput, type Model, type Project, type ProjectInput,
  type Provider, type ProviderInput, type ProviderKind,
} from "@/lib/api";
import { Button } from "./ui/button";
import { Input, Textarea } from "./ui/input";
import { FormError, Modal } from "./shared";

export const providerNames: Record<ProviderKind, string> = {
  openai: "OpenAI", anthropic: "Anthropic", gemini: "Google Gemini", ollama: "Ollama",
};
export const categories: Record<Category, string> = {
  fact: "Fact", preference: "Preference", instruction: "Instruction", decision: "Decision",
};

function FormDialog({ title, description, children, close, save, wide = false }:
  { title: string; description?: string; children: ReactNode; close: () => void;
    save: (fields: FormData) => Promise<void>; wide?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try { await save(new FormData(event.currentTarget)); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <Modal title={title} description={description} close={busy ? () => {} : close} wide={wide}>
    <form className="editor-form" onSubmit={submit}>
      {children}
      <FormError value={error} />
      <div className="form-actions">
        <Button type="button" variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
      </div>
    </form>
  </Modal>;
}

export function ProjectForm({ project, models, close, saved }:
  { project?: Project; models: string[]; close: () => void; saved: (project: Project) => void }) {
  return <FormDialog title={project ? "Edit project" : "Create project"} close={close}
    description="Keep related conversations, instructions, and files together."
    save={async (fields) => {
      const data = Object.fromEntries(fields) as ProjectInput;
      saved(await api<Project>(project ? `/projects/${project.id}` : "/projects", project ? "PUT" : "POST", data));
    }}>
    <label>Project name<Input name="name" required maxLength={100} defaultValue={project?.name} placeholder="e.g. Research lab" /></label>
    <label>Description<Textarea name="description" rows={2} maxLength={2000} defaultValue={project?.description} /></label>
    <label>Instructions<Textarea name="instructions" rows={4} maxLength={6000} defaultValue={project?.instructions}
      placeholder="Tell AI models what to keep in mind in this project." /></label>
    <label>Preferred model<Input name="preferred_model" list="project-models" maxLength={150}
      defaultValue={project?.preferred_model} placeholder="Use provider priorities" />
      <datalist id="project-models">{models.map((model) => <option key={model} value={model} />)}</datalist>
      <small>Automatic routing tries this model first when it is available.</small>
    </label>
  </FormDialog>;
}

export function MemoryForm({ memory, projects, projectId, close, saved }:
  { memory?: Memory; projects: Project[]; projectId?: string; close: () => void; saved: () => void }) {
  return <FormDialog title={memory ? "Edit memory" : "Add memory"} close={close}
    description="Save a preference, fact, instruction, or decision for future conversations."
    save={async (fields) => {
      const values = Object.fromEntries(fields);
      const data = { ...values, project_id: values.project_id || null } as MemoryInput;
      await api(memory ? `/memories/${memory.id}` : "/memories", memory ? "PUT" : "POST", data);
      saved();
    }}>
    <label>Title<Input name="title" required maxLength={100} defaultValue={memory?.title} placeholder="e.g. Documentation style" /></label>
    <label>Memory<Textarea name="content" required rows={5} maxLength={4000} defaultValue={memory?.content}
      placeholder="Use short examples when explaining technical decisions." /></label>
    <div className="form-grid">
      <label>Category<select aria-label="Category" name="category" className="field-input" defaultValue={memory?.category || "fact"}>
        {Object.entries(categories).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
      </select></label>
      <label>Scope<select aria-label="Scope" name="project_id" className="field-input" defaultValue={memory?.project_id || projectId || ""}>
        <option value="">Personal workspace</option>
        {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
    </div>
  </FormDialog>;
}

const examples: Record<ProviderKind, string> = {
  openai: "gpt-4.1-mini", anthropic: "claude-sonnet-4-6", gemini: "gemini-2.5-flash", ollama: "qwen2.5:3b",
};
const blankModel = (): Model => ({ id: "", context_window: 16384, max_output: 2048, input_price: null, output_price: null });

export function ProviderForm({ provider, localOnly, ollamaConfigured, discovered, close, saved }:
  { provider?: Provider; localOnly: boolean; ollamaConfigured: boolean; discovered: string[]; close: () => void; saved: () => void }) {
  const [kind, setKind] = useState<ProviderKind>(provider?.kind || (localOnly ? "ollama" : "openai"));
  const [name, setName] = useState(provider?.name || providerNames[kind]);
  const kinds = localOnly && !provider ? [["ollama", providerNames.ollama]]
    : Object.entries(providerNames).filter(([value]) => value !== "ollama" || ollamaConfigured);
  const [models, setModels] = useState<Model[]>(provider?.models || [blankModel()]);
  const [detecting, setDetecting] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [discoveryError, setDiscoveryError] = useState("");
  function changeModel(index: number, patch: Partial<Model>) {
    setModels((old) => old.map((model, i) => i === index ? { ...model, ...patch } : model));
  }
  async function detectModels() {
    setDetecting(true);
    setDiscoveryError("");
    try {
      const { models: installed } = await api<{ models: string[] }>("/providers/ollama/models", "POST");
      const ids = installed.filter((id) => /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,149}$/.test(id));
      setOllamaModels(ids);
      if (!ids.length) { setDiscoveryError("Install a model in Ollama and try again."); return; }
      setModels((current) => {
        const configured = current.filter((model) => model.id);
        const additions = [...new Set(ids)].filter((id) => !configured.some((model) => model.id === id));
        return [...configured, ...additions.map((id) => ({
          ...blankModel(), id, context_window: 4096, max_output: 1024,
        }))].slice(0, 30);
      });
    } catch (cause) { setDiscoveryError(errorText(cause)); }
    finally { setDetecting(false); }
  }
  return <FormDialog title={provider ? "Edit AI provider" : "Connect an AI provider"} wide close={close}
    description="Add models to this connection and choose its place in automatic routing."
    save={async (fields) => {
      const key = String(fields.get("api_key") || "").trim();
      const data: ProviderInput = {
        kind, models, name, enabled: fields.get("enabled") === "on",
        priority: Number(fields.get("priority")), requests_per_minute: Number(fields.get("requests_per_minute")),
        ...(key ? { api_key: key } : {}),
      };
      await api(provider ? `/providers/${provider.id}` : "/providers", provider ? "PUT" : "POST", data);
      saved();
    }}>
    <div className="form-grid">
      <label>Provider<select aria-label="Provider" className="field-input" value={kind} disabled={detecting} onChange={(event) => {
        const next = event.target.value as ProviderKind;
        if (name === providerNames[kind]) setName(providerNames[next]);
        setKind(next);
      }}>{kinds.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>Connection name<Input value={name} required maxLength={100} onChange={(event) => setName(event.target.value)} /></label>
    </div>
    {kind === "ollama" ? <div className="callout"><Cable size={17} /> Uses the Ollama server configured by your workspace administrator.</div> :
      <label>API key<Input key={kind} name="api_key" type="password" autoComplete="off" required={!provider?.has_key || provider.kind !== kind}
        placeholder={provider?.has_key && provider.kind === kind ? "Leave blank to keep saved key" : "Paste your provider API key"} maxLength={8192} /></label>}
    <div className="form-grid">
      <label>Routing priority<Input name="priority" type="number" min={1} max={1000} required defaultValue={provider?.priority ?? 10} />
        <small>Lower numbers are tried first.</small></label>
      <label>Requests per minute<Input name="requests_per_minute" type="number" min={0} max={100000} required
        defaultValue={provider?.requests_per_minute ?? 0} /><small>Use 0 for no workspace limit.</small></label>
    </div>
    <label className="check-label"><input name="enabled" type="checkbox" defaultChecked={provider?.enabled ?? true} /> Enable connection for chat</label>
    <div className="subsection-head"><h3>Models</h3>
      <Button type="button" size="sm" variant="secondary" disabled={models.length >= 30}
        onClick={() => setModels([...models, blankModel()])}><Plus size={15} />Add model</Button></div>
    {kind === "ollama" && <>
      <Button type="button" size="sm" variant="secondary" disabled={detecting || models.length >= 30}
        onClick={() => void detectModels()}>{detecting ? "Looking for models…" : "Add installed Ollama models"}</Button>
      <FormError value={discoveryError} />
    </>}
    {models.map((model, index) => <fieldset className="model-fields" key={index}>
      <div className="model-id-row"><label>Model ID<Input value={model.id} list="discovered-models" maxLength={150} required
        placeholder={examples[kind]} onChange={(event) => changeModel(index, { id: event.target.value })} /></label>
        {models.length > 1 && <Button type="button" variant="ghost" size="icon" aria-label={`Remove model ${index + 1}`}
          onClick={() => setModels(models.filter((_, i) => i !== index))}><Trash2 size={16} /></Button>}</div>
      <div className="form-grid">
        <label>Context window<Input type="number" min={4096} max={2000000} required value={model.context_window}
          onChange={(event) => changeModel(index, { context_window: Number(event.target.value) })} /></label>
        <label>Max output tokens<Input type="number" min={64} max={32768} required value={model.max_output}
          onChange={(event) => changeModel(index, { max_output: Number(event.target.value) })} /></label>
        {kind !== "ollama" && <>
          <label>Input USD / 1M tokens<Input type="number" step="any" min={0} max={10000} value={model.input_price ?? ""}
            onChange={(event) => changeModel(index, { input_price: event.target.value ? Number(event.target.value) : null })} /></label>
          <label>Output USD / 1M tokens<Input type="number" step="any" min={0} max={10000} value={model.output_price ?? ""}
            onChange={(event) => changeModel(index, { output_price: event.target.value ? Number(event.target.value) : null })} /></label>
        </>}
      </div>
    </fieldset>)}
    <datalist id="discovered-models">{[...new Set(kind === "ollama" ? [...discovered, ...ollamaModels] : discovered)]
      .map((id) => <option key={id} value={id} />)}</datalist>
  </FormDialog>;
}

export function RenameForm({ id, title, close, saved }:
  { id: string; title: string; close: () => void; saved: (title: string) => void }) {
  return <FormDialog title="Rename conversation" close={close} save={async (fields) => {
    const next = String(fields.get("title")).trim();
    await api(`/conversations/${id}`, "PATCH", { title: next });
    saved(next);
  }}>
    <label>Conversation name<Input name="title" required maxLength={100} defaultValue={title} /></label>
  </FormDialog>;
}
