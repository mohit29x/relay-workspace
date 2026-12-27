"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Activity, ArrowRight, Brain, Cable, Check, ChevronRight, Edit3, FileText, Folder, GitBranch, Layers,
  BarChart3, LogOut, MessageSquare, Plus, Search, Timer, Trash2, Upload, Wallet, Zap,
} from "lucide-react";
import {
  api, displayDate, errorText, sizeLabel, upload, type DocumentDetail, type DocumentInfo, type Memory,
  type Preferences, type Project, type Provider, type ProviderCheck, type Thread, type Usage, type User,
} from "@/lib/api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Confirm, Empty, FormError, Modal, Spinner } from "./shared";
import { categories, MemoryForm, ProjectForm, ProviderForm, providerNames } from "./forms";

type Remove = { path: string; title: string; description: string; after?: () => void };

function useRemove(refresh: () => Promise<void>) {
  const [target, setTarget] = useState<Remove | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function remove(value: Remove) { setError(""); setTarget(value); }
  async function run() {
    if (!target) return;
    setBusy(true);
    try { await api(target.path, "DELETE"); setTarget(null); target.after?.(); await refresh(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return { remove, dialog: target && <Confirm title={target.title} description={target.description}
    busy={busy} error={error} onConfirm={run} close={() => { if (!busy) setTarget(null); }} /> };
}

function Panel({ title, description, action, children, kicker }: {
  title: string; description: string; action?: ReactNode; children: ReactNode; kicker?: ReactNode;
}) {
  return <section className="panel-view">
    {kicker}
    <header className="panel-heading"><div><h1>{title}</h1><p>{description}</p></div>{action}</header>
    {children}
  </section>;
}

function ScopeSelect({ projects, value, change }: { projects: Project[]; value: string; change: (value: string) => void }) {
  return <select aria-label="Filter by scope" className="field-input compact-select" value={value} onChange={(event) => change(event.target.value)}>
    <option value="all">All scopes</option><option value="">Personal workspace</option>
    {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
  </select>;
}

export function statusLabel(provider: Provider) {
  if (!provider.enabled) return "Disabled";
  return { available: "Available", unavailable: "Unavailable", unchecked: "Unverified", rate_limited: "Rate limited" }[provider.availability];
}

export function ProvidersPanel({ providers, localOnly, ollamaConfigured, openChat, refresh }: {
  providers: Provider[]; localOnly: boolean; ollamaConfigured: boolean; openChat: () => void; refresh: () => Promise<void>;
}) {
  const [edit, setEdit] = useState<Provider | "new" | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ProviderCheck>>({});
  const [error, setError] = useState("");
  const deletion = useRemove(refresh);
  async function check(provider: Provider) {
    setChecking(provider.id); setError("");
    try {
      const result = await api<ProviderCheck>(`/providers/${provider.id}/check`, "POST");
      setResults((old) => ({ ...old, [provider.id]: result }));
      await refresh();
    } catch (cause) { setError(errorText(cause)); }
    finally { setChecking(null); }
  }
  const browserOnly = localOnly && !ollamaConfigured;
  const add = browserOnly ? undefined : <Button onClick={() => setEdit("new")}><Plus size={17} />Connect provider</Button>;
  return <Panel title="AI providers" description="Manage connections, model availability, and routing priority." action={add}>
    <FormError value={error} />
    {!ollamaConfigured && <div className="callout"><Cable size={17} />
      For Ollama on your computer, open the chat model picker and select Connect local Ollama.
    </div>}
    {providers.length === 0 ? <Empty icon={<Cable />} title={browserOnly ? "Choose a local model" : "Connect your first provider"}
      text={browserOnly ? "Use Browser AI or connect to Ollama on this device."
        : localOnly ? "Connect an Ollama server to run local models." : "Connect a provider to use its models in chat."}
      action={browserOnly ? <Button onClick={openChat}>Open chat</Button> : add} /> :
      <div className="entity-grid">{providers.map((provider) => {
        const paused = localOnly && provider.kind !== "ollama";
        const unconfigured = provider.kind === "ollama" && !ollamaConfigured;
        const result = results[provider.id];
        const availableModels = result?.ok ? provider.models.filter((model) =>
          !result.models.includes(model.id.replace(/^models\//, ""))).length : 0;
        return <article key={provider.id} className="entity-card">
          <div className="entity-head">
            <span className={`entity-icon provider-${provider.kind}`}><Cable size={19} /></span>
            <span className={`status-pill status-${!paused && !unconfigured && provider.enabled ? provider.availability : "disabled"}`}>
              {unconfigured ? "Ollama server required" : paused ? "Paused by local-only mode" : statusLabel(provider)}
            </span>
          </div>
          <div><h2>{provider.name}</h2><p>{providerNames[provider.kind]} · Priority {provider.priority}</p></div>
          <div className="tag-list">{provider.models.map((model) => <span className="tag" key={model.id}>{model.id}</span>)}</div>
          {result && <p className={result.ok ? "check-result" : "check-result check-error"} role="status">
            {result.message}{result.ok && ` ${result.models.length} models listed.`}
            {availableModels > 0 && ` ${availableModels} configured models were absent from the provider’s list.`}
          </p>}
          <footer className="entity-actions">
            <Button variant="secondary" size="sm" onClick={() => check(provider)} disabled={paused || unconfigured || checking !== null}>
              <Activity size={14} />{checking === provider.id ? "Checking…" : "Check connection"}
            </Button>
            <Button size="icon" variant="ghost" title="Edit provider" aria-label={`Edit ${provider.name}`}
              disabled={unconfigured} onClick={() => setEdit(provider)}><Edit3 size={16} /></Button>
            <Button size="icon" variant="ghost" title="Remove provider" aria-label={`Remove ${provider.name}`}
              onClick={() => deletion.remove({ path: `/providers/${provider.id}`, title: "Remove provider?",
                description: `Remove ${provider.name} and its saved key. Past usage will remain in your dashboard.` })}><Trash2 size={16} /></Button>
          </footer>
        </article>;
      })}</div>}
    {edit && <ProviderForm localOnly={localOnly} ollamaConfigured={ollamaConfigured} provider={edit === "new" ? undefined : edit}
      discovered={edit === "new" ? [] : results[edit.id]?.models || []}
      close={() => setEdit(null)} saved={() => { setEdit(null); void refresh(); }} />}
    {deletion.dialog}
  </Panel>;
}

export function MemoryPanel({ memories, projects, refresh, initialScope }: {
  memories: Memory[]; projects: Project[]; refresh: () => Promise<void>; initialScope: string;
}) {
  const [edit, setEdit] = useState<Memory | "new" | null>(null);
  const [scope, setScope] = useState(initialScope);
  const [filter, setFilter] = useState("");
  const deletion = useRemove(refresh);
  const filtered = memories.filter((item) => (scope === "all" || (item.project_id || "") === scope)
    && `${item.title} ${item.content}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const add = <Button onClick={() => setEdit("new")}><Plus size={17} />Add memory</Button>;
  return <Panel title="Memories" description="Review and edit the context your AI models can recall." action={add}>
    <div className="panel-toolbar"><label className="search-field"><Search size={17} /><Input aria-label="Search memories"
      placeholder="Search memories" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      <ScopeSelect projects={projects} value={scope} change={setScope} /></div>
    {filtered.length === 0 ? <Empty icon={<Brain />} title={memories.length ? "No matching memories" : "No memories yet"}
      text={memories.length ? "Try another search or scope." : "Add a memory here, or start a chat message with “Remember that…”."}
      action={memories.length ? undefined : add} /> :
      <div className="entity-grid">{filtered.map((item) => <article key={item.id} className="entity-card memory-card">
        <div className="entity-head"><span className="entity-icon"><Brain size={18} /></span>
          <span className="tag">{categories[item.category]}</span></div>
        <div><h2>{item.title}</h2><p>{item.content}</p></div>
        <footer className="entity-actions"><span className="muted entity-scope">{projects.find((project) => project.id === item.project_id)?.name || "Personal workspace"}</span>
          <Button size="icon" variant="ghost" aria-label={`Edit ${item.title}`} onClick={() => setEdit(item)}><Edit3 size={16} /></Button>
          <Button size="icon" variant="ghost" aria-label={`Delete ${item.title}`}
            onClick={() => deletion.remove({ path: `/memories/${item.id}`, title: "Delete memory?",
              description: `Remove “${item.title}” from future recall.` })}><Trash2 size={16} /></Button>
        </footer>
      </article>)}</div>}
    {edit && <MemoryForm memory={edit === "new" ? undefined : edit} projects={projects}
      projectId={scope === "all" ? undefined : scope || undefined}
      close={() => setEdit(null)} saved={() => { setEdit(null); void refresh(); }} />}
    {deletion.dialog}
  </Panel>;
}

export const acceptedFiles = ".pdf,.docx,.txt,.md,.markdown,.csv,.py,.js,.ts,.tsx,.jsx,.json,.yaml,.yml,.html,.css,.sql,.sh,.ps1,.go,.rs,.java,.c,.cpp,.h,.cs,.rb,.toml,.xml,.swift,.kt,.vue,.svelte,.ipynb";

export function KnowledgePanel({ documents, projects, refresh, initialScope, maxUploadMiB }: {
  documents: DocumentInfo[]; projects: Project[]; refresh: () => Promise<void>; initialScope: string; maxUploadMiB: number;
}) {
  const [scope, setScope] = useState(initialScope);
  const [filter, setFilter] = useState("");
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<DocumentInfo | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [uploadScope, setUploadScope] = useState("");
  const [error, setError] = useState("");
  const deletion = useRemove(refresh);
  const visible = documents.filter((doc) => (scope === "all" || (doc.project_id || "") === scope)
    && doc.filename.toLowerCase().includes(filter.trim().toLowerCase()));
  const add = <Button onClick={() => { setUploadScope(scope === "all" ? "" : scope); setFile(null); setError(""); setShowUpload(true); }}>
    <Upload size={17} />Upload document</Button>;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    if (file.size > maxUploadMiB * 1024 * 1024) {
      setError(`Documents must be ${maxUploadMiB} MiB or smaller.`);
      return;
    }
    setUploading(true); setError("");
    try { await upload(file, uploadScope || null); setShowUpload(false); await refresh(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setUploading(false); }
  }
  return <Panel title="Knowledge base" description="Upload documents and let your AI find relevant excerpts during conversations." action={add}>
    <div className="panel-toolbar"><label className="search-field"><Search size={17} /><Input aria-label="Search documents"
      placeholder="Search documents" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      <ScopeSelect projects={projects} value={scope} change={setScope} /></div>
    {visible.length === 0 ? <Empty icon={<Layers />} title={documents.length ? "No matching documents" : "No documents yet"}
      text={documents.length ? "Try another search or scope." : "Upload a PDF, DOCX, TXT, Markdown, CSV, or source file."}
      action={documents.length ? undefined : add} /> :
      <div className="data-list">{visible.map((doc) => <div className="data-row" key={doc.id}>
        <span className="entity-icon"><FileText size={18} /></span>
        <button className="row-link" onClick={() => setPreview(doc)}><strong>{doc.filename}</strong>
          <small>{sizeLabel(doc.size_bytes)} · {doc.chunk_count} excerpts · {doc.conversation_id ? "Chat attachment" :
            projects.find((project) => project.id === doc.project_id)?.name || "Personal workspace"}</small></button>
        <span className="muted date-cell">{displayDate(doc.created_at)}</span>
        <Button size="icon" variant="ghost" aria-label={`Delete ${doc.filename}`}
          onClick={() => deletion.remove({ path: `/documents/${doc.id}`, title: "Delete document?",
            description: `Remove “${doc.filename}” and its indexed excerpts from search.` })}><Trash2 size={16} /></Button>
      </div>)}</div>}
    {showUpload && <Modal title="Upload document" description={`Documents can be up to ${maxUploadMiB} MiB.`} close={() => { if (!uploading) setShowUpload(false); }}>
      <form className="editor-form" onSubmit={submit}>
        <label>File<Input type="file" accept={acceptedFiles} required onChange={(event) => setFile(event.target.files?.[0] || null)} /></label>
        <label>Scope<select aria-label="Scope" className="field-input" value={uploadScope} onChange={(event) => setUploadScope(event.target.value)}>
          <option value="">Personal workspace</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <FormError value={error} />
        <div className="form-actions"><Button type="submit" disabled={uploading || !file}>{uploading ? "Indexing document…" : "Upload and index"}</Button></div>
      </form>
    </Modal>}
    {preview && <DocumentPreview document={preview} close={() => setPreview(null)} />}
    {deletion.dialog}
  </Panel>;
}

export function DocumentPreview({ document, close }: { document: Pick<DocumentInfo, "id" | "filename">; close: () => void }) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api<DocumentDetail>(`/documents/${document.id}`).then((data) => { if (live) setDetail(data); })
      .catch((cause) => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [document.id]);
  return <Modal title={document.filename} description={detail ? `${detail.chunk_count} indexed excerpts` : undefined} wide close={close}>
    <FormError value={error} />
    {detail ? <div className="document-preview">{detail.chunks.map((chunk) => <section key={chunk.position}>
      <h3>Excerpt {chunk.position + 1}</h3><p>{chunk.body}</p>
    </section>)}</div> : !error && <Spinner label="Loading document…" />}
  </Modal>;
}

export function ProjectsPanel({ projects, current, select, refresh, threads, documents, memories, models, newChat, openChat, showMemories, showDocuments }: {
  projects: Project[]; current: string | null; select: (id: string | null) => void; refresh: () => Promise<void>;
  threads: Thread[]; documents: DocumentInfo[]; memories: Memory[]; models: string[]; newChat: (id: string) => void; openChat: (thread: Thread) => void;
  showMemories: (id: string) => void; showDocuments: (id: string) => void;
}) {
  const [edit, setEdit] = useState<Project | "new" | null>(null);
  const deletion = useRemove(refresh);
  const project = projects.find((item) => current === item.id);
  const add = <Button onClick={() => setEdit("new")}><Plus size={17} />New project</Button>;
  const projectThreads = threads.filter((thread) => thread.project_id === current);
  return <>
    {project ? <Panel title={project.name} description={project.description || "Project conversations, memories, and documents."}
      kicker={<button className="breadcrumb-link" onClick={() => select(null)}>Projects <ChevronRight size={14} /></button>}
      action={<Button onClick={() => newChat(project.id)}><Plus size={17} />New project chat</Button>}>
      <div className="project-summary">
        <div className="tag-list">
          <span className="tag">{projectThreads.length} conversations</span>
          <button className="tag tag-link" onClick={() => showMemories(project.id)}>{memories.filter((item) => item.project_id === project.id).length} memories <ArrowRight size={12} /></button>
          <button className="tag tag-link" onClick={() => showDocuments(project.id)}>{documents.filter((item) => item.project_id === project.id).length} documents <ArrowRight size={12} /></button>
          {project.preferred_model && <span className="tag">{project.preferred_model}</span>}
        </div>
        <div className="row-actions"><Button size="sm" variant="secondary" onClick={() => setEdit(project)}><Edit3 size={15} />Edit project</Button>
          <Button size="icon" variant="ghost" aria-label="Delete project" onClick={() => deletion.remove({
            path: `/projects/${project.id}`, title: "Delete project?", description: "This will remove its conversations, memories, and documents.",
            after: () => select(null),
          })}><Trash2 size={16} /></Button></div>
      </div>
      {project.instructions && <div className="project-instructions"><h2>Project instructions</h2><p>{project.instructions}</p></div>}
      <div className="subsection-head"><h2>Project history</h2></div>
      {projectThreads.length ? <div className="data-list">{projectThreads.map((thread) => <div className="data-row" key={thread.id}>
        <span className="entity-icon"><MessageSquare size={17} /></span>
        <button className="row-link" onClick={() => openChat(thread)}><strong>{thread.title}</strong><small>{displayDate(thread.updated_at)}</small></button>
        <ArrowRight size={17} />
      </div>)}</div> : <Empty icon={<MessageSquare />} title="No project conversations" text="Start a chat to build this project’s history." />}
    </Panel> : <Panel title="Projects" description="Keep related conversations, instructions, and knowledge together." action={add}>
      {projects.length ? <div className="entity-grid">{projects.map((item) => <button className="entity-card project-card" key={item.id} onClick={() => select(item.id)}>
        <div className="entity-head"><span className="entity-icon"><Folder size={19} /></span><ArrowRight size={17} /></div>
        <div><h2>{item.name}</h2><p>{item.description || "Open project"}</p></div>
        <span className="muted">{threads.filter((thread) => thread.project_id === item.id).length} conversations</span>
      </button>)}</div> : <Empty icon={<Folder />} title="No projects yet" text="Create a project to give its chats their own instructions, memory, and knowledge." action={add} />}
    </Panel>}
    {edit && <ProjectForm project={edit === "new" ? undefined : edit} models={models} close={() => setEdit(null)} saved={(item) => {
      setEdit(null); void refresh().then(() => select(item.id));
    }} />}
    {deletion.dialog}
  </>;
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
function costLabel(cost: number | null) { return cost === null ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(cost); }

export function UsagePanel({ providers, localOnly = false, ollamaConfigured = true }: {
  providers: Provider[]; localOnly?: boolean; ollamaConfigured?: boolean;
}) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Usage | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(0);
  useEffect(() => {
    const id = ++alive.current;
    api<Usage>(`/usage?days=${days}`).then((view) => {
      if (alive.current === id) { setData(view); setError(""); }
    }).catch((cause) => { if (alive.current === id) setError(errorText(cause)); });
    return () => { alive.current++; };
  }, [days]);
  const totals = data?.totals;
  const stats = totals ? [
    { label: "Provider requests", value: String(totals.requests), icon: <Activity size={18} /> },
    { label: "Total tokens", value: compact.format(totals.input_tokens + totals.output_tokens), icon: <Zap size={18} /> },
    { label: "Estimated API cost", value: costLabel(totals.estimated_cost), icon: <Wallet size={18} /> },
    { label: "Average latency", value: totals.latency_ms ? `${(totals.latency_ms / 1000).toFixed(2)} s` : "—", icon: <Timer size={18} /> },
    { label: "Fallback requests", value: String(totals.fallbacks), icon: <GitBranch size={18} /> },
    { label: "Connected providers", value: String(providers.filter((provider) => provider.enabled).length), icon: <Cable size={18} /> },
  ] : [];
  return <Panel title="Usage dashboard" description="Track requests, models, tokens, latency, and costs."
    action={<select className="field-input compact-select" aria-label="Usage period" value={days} onChange={(event) => { setDays(Number(event.target.value)); setError(""); }}>
      <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option>
    </select>}>
    <FormError value={error} />
    {!error && data?.days !== days && <Spinner label="Loading usage…" />}
    {data?.days === days && <>
      <div className="metric-grid">{stats.map((stat) => <article className="metric" key={stat.label}>
        {stat.icon}<span>{stat.label}</span><strong>{stat.value}</strong>
      </article>)}</div>
      {(totals?.unpriced_requests || totals?.estimated_token_requests) ? <p className="section-note">
        {totals.unpriced_requests > 0 && `${totals.unpriced_requests} requests have no cost estimate. `}
        {totals.estimated_token_requests > 0 && `${totals.estimated_token_requests} requests include estimated token counts.`}
      </p> : null}
      <div className="subsection-head"><h2>Provider availability</h2></div>
      {providers.length ? <div className="data-list">{providers.map((provider) => {
        const paused = localOnly && provider.kind !== "ollama";
        const unconfigured = provider.kind === "ollama" && !ollamaConfigured;
        return <div className="data-row" key={provider.id}>
          <span className="entity-icon"><Cable size={17} /></span><div className="row-link"><strong>{provider.name}</strong>
            <small>{provider.models.map((model) => model.id).join(", ")}</small></div>
          <span className={`status-pill status-${!paused && !unconfigured && provider.enabled ? provider.availability : "disabled"}`}>
            {unconfigured ? "Ollama server required" : paused ? "Paused by local-only mode" : statusLabel(provider)}
          </span>
        </div>;
      })}</div> : <p className="section-note">No providers connected.</p>}
      <div className="subsection-head"><h2>Usage by model</h2></div>
      {data.models.length ? <div className="table-wrap"><table><thead><tr><th>Model</th><th>Requests</th><th>Input / output</th><th>Average latency</th><th>Est. cost</th></tr></thead>
        <tbody>{data.models.map((entry) => <tr key={`${entry.provider}/${entry.model}`}><td><strong>{entry.model}</strong><small>{entry.provider}</small></td>
          <td>{entry.requests}</td><td>{compact.format(entry.input_tokens)} / {compact.format(entry.output_tokens)}</td>
          <td>{(entry.latency_ms / 1000).toFixed(2)} s</td><td>{costLabel(entry.estimated_cost)}</td></tr>)}</tbody></table></div> :
        <Empty icon={<BarChart3 />} title="No usage in this period" text="Provider requests will appear here after you start chatting." />}
      {data.events.length > 0 && <><div className="subsection-head"><h2>Recent requests</h2></div>
        <div className="table-wrap"><table><thead><tr><th>Provider / model</th><th>Status</th><th>Latency</th><th>Date</th></tr></thead>
          <tbody>{data.events.map((event) => <tr key={event.id}><td><strong>{event.provider}</strong><small>{event.model}</small></td>
            <td>{event.status}{event.fallback && " · Fallback"}</td><td>{event.latency_ms} ms</td><td>{displayDate(event.created_at)}</td></tr>)}</tbody></table></div></>}
    </>}
  </Panel>;
}

export type Theme = "light" | "dark" | "system";
export function SettingsPanel({ user, update, theme, setTheme, logout }: {
  user: User; update: (user: User) => void; theme: Theme; setTheme: (theme: Theme) => void; logout: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const draft: Preferences = { name: String(fields.get("name")), memory_enabled: fields.has("memory_enabled"),
      learn_memories: fields.has("learn_memories"), auto_route: fields.has("auto_route"),
      allow_fallback: fields.has("allow_fallback"), local_models_only: fields.has("local_models_only") };
    setBusy(true); setError(""); setSaved(false);
    try { update(await api<User>("/auth/me", "PATCH", draft)); setSaved(true); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const options = [
    ["memory_enabled", "Use saved memories in chat", "Retrieve relevant personal and project memories when your model needs context."],
    ["learn_memories", "Save explicit memories from chat", "Save messages beginning with phrases such as “Remember that” or “I prefer”."],
    ["auto_route", "Enable automatic routing by default", "Start new chats with automatic provider selection."],
    ["allow_fallback", "Allow automatic fallback", "Try another eligible connection when an automatic request fails before streaming text."],
    ["local_models_only", "Local models only", "Use Browser AI and Ollama for chat, and pause cloud provider connections."],
  ] as const;
  return <Panel title="Settings" description="Manage your profile, memory, routing, and appearance.">
    <form className="settings-form" onSubmit={save} onChange={() => setSaved(false)}>
      <section className="settings-card"><h2>Account</h2>
        <div className="form-grid"><label>Name<Input name="name" defaultValue={user.name} maxLength={100} required /></label>
          <label>Email<Input value={user.email} readOnly /></label></div>
      </section>
      <section className="settings-card"><h2>Appearance</h2><label>Theme
        <select aria-label="Theme" className="field-input compact-select" value={theme} onChange={(event) => setTheme(event.target.value as Theme)}>
          <option value="dark">Dark</option><option value="light">Light</option><option value="system">System</option>
        </select></label>
      </section>
      <section className="settings-card"><h2>Chat preferences</h2>
        {options.map(([key, title, description]) => <label className="settings-toggle" key={key}>
          <span><strong>{title}</strong><small>{description}</small></span>
          <input type="checkbox" className="switch" name={key} defaultChecked={user[key]} />
        </label>)}
      </section>
      <FormError value={error} />
      <div className="settings-actions"><Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save settings"}</Button>
        {saved && <span role="status" className="saved-message"><Check size={16} />Settings saved</span>}
        <Button type="button" variant="secondary" onClick={() => void logout().catch((cause) => setError(errorText(cause)))}>
          <LogOut size={16} />Sign out</Button></div>
    </form>
  </Panel>;
}
