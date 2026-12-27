"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BarChart3, Brain, Cable, Database, Folder, Globe, Menu, MessageSquare, Plus, Search, Settings, X } from "lucide-react";
import { api, ApiError, displayDate, errorText, type DocumentInfo, type Memory, type Project, type Provider, type SearchResult, type Thread, type ThreadDetail, type User } from "@/lib/api";
import type { TransferKind } from "@/lib/external";
import { AuthView } from "./auth-view";
import { Chat } from "./chat";
import { ContextExport, ContextImport } from "./context-transfer";
import { KnowledgePanel, MemoryPanel, ProjectsPanel, ProvidersPanel, SettingsPanel, UsagePanel, type Theme } from "./panels";
import { WebsitesPanel } from "./websites";
import { Empty, FormError, Mark, Modal, Spinner } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const sections = [
  { id: "projects", title: "Projects", icon: Folder },
  { id: "memories", title: "Memories", icon: Brain },
  { id: "knowledge", title: "Knowledge base", icon: Database },
  { id: "providers", title: "AI providers", icon: Cable },
  { id: "websites", title: "AI websites", icon: Globe },
  { id: "usage", title: "Usage dashboard", icon: BarChart3 },
] as const;
type PanelId = typeof sections[number]["id"] | "settings" | "chat";

function SearchDialog({ close, choose, projects }: {
  close: () => void; choose: (thread: Thread) => void; projects: Project[];
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState({ project_id: "", model: "", website: "", updated_from: "", updated_through: "" });
  const [results, setResults] = useState<SearchResult[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    const timeout = window.setTimeout(() => {
      const parameters = new URLSearchParams(Object.entries({ q: query.trim(), ...filters }).filter(([, value]) => value));
      if (filters.updated_from || filters.updated_through) {
        parameters.set("timezone", Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      }
      api<SearchResult[]>(`/conversations?${parameters}`).then((threads) => {
        if (live) { setResults(threads); setError(""); }
      }).catch((cause) => { if (live) setError(errorText(cause)); })
        .finally(() => { if (live) setLoading(false); });
    }, 180);
    return () => { live = false; window.clearTimeout(timeout); };
  }, [query, filters]);
  function filter(key: keyof typeof filters, value: string) {
    setLoading(true);
    setFilters((current) => ({ ...current, [key]: value }));
  }
  return <Modal title="Search conversations" close={close}>
    <label className="search-field search-dialog-field"><Search size={18} />
      <Input autoFocus aria-label="Search conversations" placeholder="Search titles and messages…" value={query} maxLength={160}
        onChange={(event) => { setLoading(true); setQuery(event.target.value); }} />
    </label>
    <div className="editor-form search-filters">
      <label>Project<select className="field-input" value={filters.project_id} onChange={(event) => filter("project_id", event.target.value)}>
        <option value="">All projects and personal chats</option>
        {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <div className="form-grid">
        <label>Model<Input value={filters.model} maxLength={150} onChange={(event) => filter("model", event.target.value)} /></label>
        <label>Website<Input value={filters.website} maxLength={100} onChange={(event) => filter("website", event.target.value)} /></label>
        <label>Updated from<Input type="date" value={filters.updated_from} onChange={(event) => filter("updated_from", event.target.value)} /></label>
        <label>Updated through<Input type="date" value={filters.updated_through} onChange={(event) => filter("updated_through", event.target.value)} /></label>
      </div>
    </div>
    <FormError value={error} />
    {loading ? <Spinner label="Searching…" /> : results.length ? <div className="search-results">{results.slice(0, 30).map((thread) =>
      <button key={thread.id} onClick={() => choose(thread)}><MessageSquare size={15} />
        <span>{thread.title}{thread.snippet && <small className="search-snippet">{thread.snippet}</small>}</span>
        <small>{displayDate(thread.updated_at)}</small></button>
    )}</div> : !error && <p className="section-note">No conversations found.</p>}
  </Modal>;
}

export function Workspace() {
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState("");
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [maxUploadMiB, setMaxUploadMiB] = useState(10);
  const [ollamaConfigured, setOllamaConfigured] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [theme, setThemeValue] = useState<Theme>("dark");
  const [page, setPage] = useState<PanelId>("chat");
  const [projects, setProjects] = useState<Project[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [documents, setDocuments] = useState<DocumentInfo[]>([]);
  const [thread, setThread] = useState<Thread | null>(null);
  const [draftProject, setDraftProject] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [scope, setScope] = useState("all");
  const [revision, setRevision] = useState(0);
  const [workspaceError, setWorkspaceError] = useState("");
  const [mobile, setMobile] = useState(false);
  const [search, setSearch] = useState(false);
  const [running, setRunning] = useState(false);
  const [transfer, setTransfer] = useState<{ mode: TransferKind; current?: Thread | null; sourceName?: string } | null>(null);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const session = useRef<string | null>(null);

  function setTheme(next: Theme) {
    setThemeValue(next);
    window.localStorage.setItem("relay-theme", next);
  }

  useEffect(() => {
    const stored = window.localStorage.getItem("relay-theme");
    if (stored === "dark" || stored === "light" || stored === "system") setThemeValue(stored);
  }, []);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => { document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme; };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [theme]);

  const signIn = useCallback((next: User) => { session.current = next.id; setUser(next); }, []);
  const initialize = useCallback(async () => {
    setAuthError(""); setAuthReady(false);
    try {
      const config = await api<{ allow_registration: boolean; max_upload_mib?: number; ollama_configured?: boolean }>("/auth/config");
      setAllowRegistration(config.allow_registration);
      setMaxUploadMiB(config.max_upload_mib ?? 10);
      setOllamaConfigured(config.ollama_configured ?? true);
      try { signIn(await api<User>("/auth/me")); }
      catch (cause) { if (!(cause instanceof ApiError && cause.status === 401)) throw cause; }
    } catch (cause) { setAuthError(errorText(cause)); }
    finally { setAuthReady(true); }
  }, [signIn]);

  useEffect(() => { void initialize(); }, [initialize]);

  const refresh = useCallback(async () => {
    const owner = session.current;
    if (!owner) return;
    try {
      const [nextProjects, nextThreads, nextProviders, nextMemories, nextDocuments] = await Promise.all([
        api<Project[]>("/projects"), api<Thread[]>("/conversations"), api<Provider[]>("/providers"),
        api<Memory[]>("/memories"), api<DocumentInfo[]>("/documents"),
      ]);
      if (session.current !== owner) return;
      setProjects(nextProjects); setThreads(nextThreads); setProviders(nextProviders); setMemories(nextMemories); setDocuments(nextDocuments);
      setWorkspaceError("");
      return nextThreads;
    } catch (cause) {
      if (session.current !== owner) return;
      if (cause instanceof ApiError && cause.status === 401) { session.current = null; setUser(null); setWorkspaceReady(false); }
      else setWorkspaceError(errorText(cause));
    }
  }, []);
  const owner = user?.id;
  useEffect(() => {
    if (!owner) return;
    let live = true;
    void refresh().then(async (loaded) => {
      if (!live) return;
      const id = new URLSearchParams(window.location.search).get("chat");
      let selected = loaded?.find((item) => item.id === id) || null;
      if (loaded && id && !selected) {
        try {
          selected = (await api<{ conversation: Thread }>(`/conversations/${encodeURIComponent(id)}`)).conversation;
        } catch (cause) {
          if (live && !(cause instanceof ApiError && [404, 422].includes(cause.status))) setWorkspaceError(errorText(cause));
        }
      }
      if (live) { setThread(selected); setWorkspaceReady(true); }
    });
    return () => { live = false; };
  }, [owner, refresh]);

  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && owner) {
        event.preventDefault(); setSearch((old) => !old);
      }
    }
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [owner]);

  function navigate(next: PanelId, nextScope = "all") { setPage(next); setScope(nextScope); setMobile(false); setWorkspaceError(""); }

  function rememberThread(id: string | null) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("chat", id); else url.searchParams.delete("chat");
    window.history.replaceState(null, "", url);
  }

  function newChat(project?: string) {
    if (running) { setWorkspaceError("Stop the active response before starting another chat."); return; }
    setThread(null); setDraftProject(project || null); setRevision((old) => old + 1);
    rememberThread(null); navigate("chat");
  }

  function openChat(item: Thread) {
    if (running && item.id !== thread?.id) { setWorkspaceError("Stop the active response before switching conversations."); setSearch(false); return; }
    setThread(item); setDraftProject(item.project_id); rememberThread(item.id); navigate("chat"); setSearch(false);
  }

  async function openConversation(id: string) {
    if (running) return;
    const local = threads.find((item) => item.id === id);
    try {
      openChat(local || (await api<ThreadDetail>(`/conversations/${encodeURIComponent(id)}`)).conversation);
    } catch (cause) { setWorkspaceError(errorText(cause)); }
  }

  async function logout() {
    try {
      await api("/auth/logout", "POST");
    } finally {
      session.current = null;
      setUser(null); setWorkspaceReady(false); setThread(null); setDraftProject(null); setProjectId(null);
      setThreads([]); setProjects([]); setProviders([]); setMemories([]); setDocuments([]);
      setRunning(false); setSearch(false); setTransfer(null); setPage("chat"); rememberThread(null);
    }
  }

  if (!authReady) return <div className="startup"><Mark /><Spinner label="Opening Relay…" /></div>;
  if (authError) return <div className="startup"><Mark /><Empty icon={<Cable />} title="Relay could not connect"
    text={authError} action={<Button onClick={() => void initialize()}>Try again</Button>} /></div>;
  if (!user) return <AuthView allowRegistration={allowRegistration} onLogin={signIn} />;
  if (!workspaceReady) return <div className="startup"><Mark /><Spinner label="Loading workspace…" /></div>;

  const mainTitle = page === "settings" ? "Settings" : sections.find((section) => section.id === page)?.title;
  const chatProject = projects.find((project) => project.id === (thread?.project_id || draftProject));
  const transferThreads = thread && !threads.some((item) => item.id === thread.id) ? [thread, ...threads] : threads;
  const closeTransfer = () => setTransfer(null);
  const updateWorkspace = async () => { await refresh(); };
  return <div className="workspace-shell">
    {mobile && <button type="button" className="sidebar-scrim" aria-label="Close navigation" onClick={() => setMobile(false)} />}
    <aside className={`sidebar ${mobile ? "sidebar-open" : ""}`} aria-label="Workspace navigation">
      <div className="sidebar-brand">
        <button className="wordmark" type="button" onClick={() => newChat()}><Mark /> <span>Relay</span></button>
        <Button size="icon" variant="ghost" className="mobile-menu" aria-label="Close sidebar" onClick={() => setMobile(false)}><X size={19} /></Button>
      </div>
      <Button className="new-chat" variant="secondary" onClick={() => newChat()}><Plus size={18} />New chat</Button>
      <button className="nav-item search-button" onClick={() => setSearch(true)}><Search size={17} /><span>Search</span><kbd>Ctrl K</kbd></button>
      <div className="sidebar-scroll">
        <div className="nav-group"><span className="nav-label">Workspace</span>
          {sections.map(({ id, title, icon: Icon }) => <button key={id} type="button" className={`nav-item ${page === id ? "nav-active" : ""}`}
            aria-current={page === id ? "page" : undefined} onClick={() => { if (id === "projects") setProjectId(null); navigate(id); }}>
            <Icon size={17} /><span>{title}</span>
          </button>)}
        </div>
        <div className="nav-group recent"><span className="nav-label">Recent conversations</span>
          {threads.length ? threads.slice(0, 18).map((item) => <button className={`nav-item recent-item ${page === "chat" && thread?.id === item.id ? "nav-active" : ""}`}
            key={item.id} title={item.title} type="button" onClick={() => openChat(item)}><MessageSquare size={15} /><span>{item.title}</span></button>) :
            <span className="sidebar-empty">No conversations yet</span>}
        </div>
      </div>
      <div className="sidebar-bottom">
        <button type="button" className={`nav-item ${page === "settings" ? "nav-active" : ""}`} onClick={() => navigate("settings")}><Settings size={17} /><span>Settings</span></button>
        <button type="button" className="account-tile" onClick={() => navigate("settings")}>
          <span className="avatar">{user.name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]?.toUpperCase()).join("")}</span>
          <span><strong>{user.name}</strong><small>Personal workspace</small></span>
        </button>
      </div>
    </aside>
    <main className="workspace-main">
      {workspaceError && <div className="workspace-error"><FormError value={workspaceError} />
        <Button size="sm" variant="secondary" onClick={() => void refresh()}>Refresh workspace</Button></div>}
      <div className="chat-container" hidden={page !== "chat"}>
        <Chat user={user} threadId={thread?.id || null} project={chatProject}
          providers={ollamaConfigured ? providers : providers.filter(({ kind }) => kind !== "ollama")}
          revision={revision} maxUploadMiB={maxUploadMiB} setThread={(item) => { setThread(item); rememberThread(item.id); }}
          deleted={() => { newChat(); void refresh(); }} refresh={updateWorkspace} setRunning={setRunning}
          openMenu={() => setMobile(true)} showProviders={() => navigate("providers")}
          showWebsites={() => navigate("websites")} transferContext={(mode) => setTransfer({ mode, current: thread })}
          openConversation={(id) => void openConversation(id)}
          showMemory={() => navigate("memories", chatProject?.id || "all")} />
      </div>
      {page !== "chat" && <>
        <header className="workspace-topbar panel-topbar">
          <Button size="icon" variant="ghost" className="mobile-menu" aria-label="Open navigation" onClick={() => setMobile(true)}><Menu size={20} /></Button>
          <span className="topbar-title">{mainTitle}</span>
        </header>
        <div className="panel-scroll" key={`${page}:${scope}`}>
          {page === "projects" && <ProjectsPanel projects={projects} current={projectId} select={setProjectId} refresh={updateWorkspace}
            threads={threads} documents={documents} memories={memories} models={Array.from(new Set(providers.flatMap((p) => p.models.map((m) => m.id))))}
            newChat={newChat} openChat={openChat} showMemories={(id) => navigate("memories", id)}
            showDocuments={(id) => navigate("knowledge", id)} />}
          {page === "memories" && <MemoryPanel memories={memories} projects={projects} refresh={updateWorkspace} initialScope={scope} />}
          {page === "knowledge" && <KnowledgePanel documents={documents} projects={projects} refresh={updateWorkspace}
            initialScope={scope} maxUploadMiB={maxUploadMiB} />}
          {page === "providers" && <ProvidersPanel providers={providers} localOnly={user.local_models_only}
            ollamaConfigured={ollamaConfigured} openChat={() => navigate("chat")} refresh={updateWorkspace} />}
          {page === "websites" && <WebsitesPanel running={running} transfer={(mode) => setTransfer({ mode })} />}
          {page === "usage" && <UsagePanel providers={providers} localOnly={user.local_models_only} ollamaConfigured={ollamaConfigured} />}
          {page === "settings" && <SettingsPanel user={user} update={setUser} theme={theme} setTheme={setTheme} logout={logout} />}
        </div>
      </>}
    </main>
    {search && <SearchDialog close={() => setSearch(false)} choose={openChat} projects={projects} />}
    {(transfer?.mode === "export" || transfer?.mode === "handoff") && <ContextExport threads={transferThreads} projects={projects}
      current={transfer.current} close={closeTransfer} handoff={transfer.mode === "handoff" ? (current, sourceName) => {
        setTransfer({ mode: "import", current, sourceName });
      } : undefined} />}
    {transfer?.mode === "import" && <ContextImport threads={transferThreads} projects={projects}
      current={transfer.current} close={closeTransfer} sourceName={transfer.sourceName} saved={(item) => {
        closeTransfer(); openChat(item); setRevision((value) => value + 1); void refresh();
      }} />}
  </div>;
}
