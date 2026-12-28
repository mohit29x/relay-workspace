"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowDown, ArrowRight, ArrowUp, BookOpen, Brain, ChevronDown, CircleHelp, Code2, Copy, Edit3, FileText,
  Cpu, Download, GitBranch, Globe, Menu, MessageSquare, MoreHorizontal, Paperclip, RotateCcw, Square, Trash2, Upload, X,
} from "lucide-react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import {
  api, errorText, generate, upload, type Attachment, type Message, type Project, type Provider, type ReplyLength,
  type Route, type StreamEvent, type Thread, type ThreadDetail, type Turn, type User,
} from "@/lib/api";
import { BrowserModel, continuePrompt, generateInBrowser, supportsBrowserAI, type BrowserDevice } from "@/lib/browser-ai";
import { installedModels } from "@/lib/local-ollama";
import { browserModels, defaultBrowserModel, isBrowserModelId, type BrowserModelId } from "@/lib/browser-models";
import type { TransferKind } from "@/lib/external";
import { Button } from "./ui/button";
import { Input, Textarea } from "./ui/input";
import { Confirm, FormError, Mark, Modal, Spinner } from "./shared";
import { acceptedFiles, DocumentPreview } from "./panels";
import { RenameForm } from "./forms";
import { PromptTemplates } from "./prompt-templates";
import { CompareModels, type ComparisonChoice } from "./compare-models";

type Props = {
  user: User; threadId: string | null; project?: Project; providers: Provider[]; revision: number;
  maxUploadMiB: number;
  setThread: (thread: Thread) => void; deleted: () => void; refresh: () => Promise<void>;
  setRunning: (value: boolean) => void; openMenu: () => void; showProviders: () => void; showMemory: () => void;
  showWebsites: () => void; transferContext: (mode: TransferKind) => void;
  openConversation: (id: string) => void;
};
type Pending = { file: File; uploaded?: Attachment };
const prompts = [
  { icon: <BookOpen size={17} />, title: "Make a plan", text: "Help me break a goal into a practical plan. Ask me what I’m working toward first." },
  { icon: <Code2 size={17} />, title: "Write or review code", text: "Help me review a piece of code for correctness and readability. Ask me to share it." },
  { icon: <FileText size={17} />, title: "Summarize a document", text: "Summarize the attached document. Give me the key points, decisions, and any open questions.", attach: true },
  { icon: <Brain size={17} />, title: "Save a preference", text: "Remember that I prefer ", focusEnd: true },
];

function MessageBody({ message, live, onCopy, onEdit, onRegenerate, onBranch, onContinue, showDocument, busy, last }: {
  message: Message; live?: boolean; onCopy: (value: string) => Promise<boolean>; onEdit?: () => void;
  onRegenerate?: () => void; onBranch?: () => void; onContinue?: () => void;
  showDocument: (document: Attachment) => void; busy: boolean; last: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const assistant = message.role === "assistant";
  return <article className={`chat-message message-${message.role}`} aria-label={assistant ? "Assistant response" : "Your message"}>
    {assistant && <div className="message-brand"><Mark /><div><strong>Relay</strong>{message.model && <small>{message.model}</small>}</div></div>}
    {!!message.attachments.length && <div className="message-attachments">{message.attachments.map((doc) =>
      <button key={doc.id} className="attachment-chip" onClick={() => showDocument(doc)}><FileText size={14} />{doc.filename}</button>)}</div>}
    {assistant ? <div className="markdown-content">
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={{
        img: ({ alt }) => <span>{alt || "Image"}</span>,
        a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      }}>{message.content}</Markdown>
      {live && <span className="stream-caret" aria-label="Streaming response" />}
    </div> : <div className="user-content">{message.content}</div>}
    {message.sources.length > 0 && <div className="source-list" aria-label="Document sources">{message.sources.map((source) =>
      <button className="attachment-chip" key={source.label} title={`Excerpt ${source.position}`}
        onClick={() => showDocument({ id: source.document_id, filename: source.filename })}>
        <FileText size={14} />[{source.label}] {source.filename}
      </button>)}</div>}
    {message.status !== "complete" && <span className="message-status">{message.status === "stopped" ? "Generation stopped" : "Response interrupted"}</span>}
    {message.timing && <small className="reply-timing" aria-label="Reply timing">
      Load {(message.timing.load_ms / 1000).toFixed(2)} s · Prepare {(message.timing.prepare_ms / 1000).toFixed(2)} s ·
      Generate {(message.timing.generate_ms / 1000).toFixed(2)} s{message.timing.limited && " · Limit reached"}
    </small>}
    {!live && <div className="message-tools">
      {onContinue && <Button variant="ghost" size="sm" onClick={onContinue} disabled={busy}>Continue <ArrowRight size={14} /></Button>}
      <Button size="icon" variant="ghost" title="Copy message" aria-label="Copy message" onClick={async () => {
        if (await onCopy(message.content)) { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }
      }}><Copy size={15} /></Button>{copied && <small role="status">Copied</small>}
      {onEdit && <Button size="icon" variant="ghost" title="Edit and resend" aria-label="Edit and resend" onClick={onEdit} disabled={busy}><Edit3 size={15} /></Button>}
      {onBranch && <Button size="icon" variant="ghost" title="Branch from here" aria-label="Branch from here"
        onClick={onBranch} disabled={busy}><GitBranch size={15} /></Button>}
      {last && onRegenerate && <Button size="icon" variant="ghost" title={assistant ? "Regenerate response" : "Retry response"}
        aria-label={assistant ? "Regenerate response" : "Retry response"} onClick={onRegenerate} disabled={busy}><RotateCcw size={15} /></Button>}
    </div>}
  </article>;
}

export function Chat({ user, threadId, project, providers, revision, setThread, deleted, refresh, setRunning,
  openMenu, showProviders, showMemory, showWebsites, transferContext, openConversation, maxUploadMiB }: Props) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [live, setLive] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route | null>(null);
  const [automatic, setAutomatic] = useState(user.auto_route);
  const browserPreference = `relay-browser-ai-${user.id}`;
  const [chosenLength, setLength] = useState<ReplyLength | undefined>(undefined);
  const [installed, setInstalled] = useState<string[]>([]);
  const [directModel, setDirectModel] = useState("");
  const [pc, setPC] = useState<{ models: string[]; online: boolean } | null>(null);
  const [usingPC, setUsingPC] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pcBusy, setPCBusy] = useState(false);
  const [pcError, setPCError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [compareOpen, setCompareOpen] = useState(false);
  const [browserSelection, setBrowserSelection] = useState<BrowserModelId | null>(() => {
    const stored = typeof window !== "undefined" ? window.localStorage.getItem(browserPreference) : null;
    if (stored === "true") return defaultBrowserModel;
    return isBrowserModelId(stored) ? stored : null;
  });
  const browserSelected = browserSelection !== null;
  const browserInfo = browserModels[browserSelection ?? defaultBrowserModel];
  const [browserDevice, setBrowserDevice] = useState<BrowserDevice | null>(null);
  const [browserLoading, setBrowserLoading] = useState("");
  const [branching, setBranching] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [editing, setEditing] = useState<Message | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [preview, setPreview] = useState<Attachment | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [showBottom, setShowBottom] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const working = useRef(false);
  const browserModel = useRef<BrowserModel | null>(null);
  const browserAbort = useRef<AbortController | null>(null);
  const streamAbort = useRef<AbortController | null>(null);
  const preparation = useRef<{ controller: AbortController; promise: Promise<BrowserDevice> } | null>(null);
  const skipThread = useRef<string | null>(null);
  const nearBottom = useRef(true);
  const activeProviders = providers.filter((provider) => provider.enabled && (!user.local_models_only || provider.kind === "ollama"));
  const selected = activeProviders.find((provider) => provider.id === providerId) || activeProviders[0];
  const selectedModel = selected?.models.find((model) => model.id === modelId) || selected?.models[0];
  const onDevice = browserSelected || Boolean(directModel);
  const localOnly = onDevice || (!automatic && selected?.kind === "ollama");
  const length = chosenLength ?? (localOnly ? "quick" : undefined);
  const canSend = usingPC ? Boolean(pc?.online && pc.models.includes(directModel))
    : browserSelected ? supportsBrowserAI() : Boolean(directModel || (automatic ? activeProviders.length : selectedModel));
  const remote = detail?.generation_active && !busy;
  const locked = busy || Boolean(remote);
  const messages = detail?.messages || [];
  const lastMessage = messages.at(-1);
  const continuationProvider = activeProviders.find((provider) => provider.kind === "ollama" &&
    provider.name === lastMessage?.provider && provider.models.some((model) => model.id === lastMessage?.model));
  const canContinue = !draft && !pending.length && lastMessage?.role === "assistant" && Boolean(lastMessage.timing?.limited) && (
    browserSelected ? lastMessage.provider === "Browser AI" && lastMessage.model === browserInfo.name :
    directModel ? lastMessage.provider === (usingPC ? "Ollama on my PC" : "Ollama on this device") &&
      lastMessage.model === directModel :
    Boolean(continuationProvider && (automatic || selected?.id === continuationProvider.id)));
  const title = detail?.conversation.title || "New chat";

  useEffect(() => () => {
    browserAbort.current?.abort();
    streamAbort.current?.abort();
    preparation.current?.controller.abort();
    browserModel.current?.close();
  }, []);

  useEffect(() => {
    if (threadId && skipThread.current === threadId) { skipThread.current = null; return; }
    if (working.current) return;
    let alive = true;
    queueMicrotask(() => {
      if (!alive) return;
      setDetail(null); setError(""); setRoute(null); setNotice(""); setDraft(""); setPending([]);
      setAutomatic(user.auto_route); setProviderId(""); setModelId("");
      nearBottom.current = true;
      if (threadId) setLoading(true); else setLoading(false);
    });
    if (threadId) api<ThreadDetail>(`/conversations/${threadId}`).then((data) => {
      if (alive) setDetail(data);
    }).catch((cause) => { if (alive) setError(errorText(cause)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
    // The user's default is applied when opening a conversation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, revision]);

  useEffect(() => {
    if (!remote || !threadId) return;
    let alive = true;
    const timer = window.setInterval(() => {
      api<ThreadDetail>(`/conversations/${threadId}`).then((data) => {
        if (alive) {
          setDetail(data);
          if (!data.generation_active) setStopping(false);
        }
      }).catch((cause) => { if (alive) setError(errorText(cause)); });
    }, 1200);
    return () => { alive = false; window.clearInterval(timer); };
  }, [remote, threadId]);

  useEffect(() => { if (nearBottom.current) footer.current?.scrollIntoView({ block: "end" }); }, [messages.length, live, loading]);
  useEffect(() => {
    const element = input.current;
    if (element) { element.style.height = "auto"; element.style.height = `${Math.min(element.scrollHeight, 156)}px`; }
  }, [draft]);

  function addFiles(files: FileList | null) {
    if (!files) return;
    const incoming = Array.from(files);
    if (incoming.some((file) => file.size > maxUploadMiB * 1024 * 1024)) {
      setError(`Documents must be ${maxUploadMiB} MiB or smaller.`);
      return;
    }
    if (pending.length + incoming.length > 8) {
      setError("Attach up to eight documents per message.");
      return;
    }
    setError("");
    setPending((items) => [...items, ...incoming.map((file) => ({ file }))]);
    if (fileInput.current) fileInput.current.value = "";
  }

  function prepareBrowserModel(local: BrowserModel) {
    if (preparation.current) return preparation.current.promise;
    const controller = new AbortController();
    const { name, gpuOnly } = browserModels[local.id];
    if (!local.ready) setBrowserLoading(`Starting ${name}…`);
    const promise = local.load(AbortSignal.any([controller.signal, AbortSignal.timeout(gpuOnly ? 3_600_000 : 600_000)]),
      (percent) => setBrowserLoading(percent < 100 ? `Loading ${name}… ${percent}%` : `Starting ${name}…`),
      () => setBrowserLoading(`Starting ${name} on the CPU…`),
    ).then((device) => {
      controller.signal.throwIfAborted();
      setBrowserDevice(device);
      return device;
    }).finally(() => {
      if (preparation.current?.controller === controller) {
        preparation.current = null;
        setBrowserLoading("");
      }
    });
    preparation.current = { controller, promise };
    return promise;
  }

  function preloadBrowserModel(id: BrowserModelId) {
    if (supportsBrowserAI() && !working.current && !preparation.current && !browserModel.current?.ready) {
      const local = browserModel.current ??= new BrowserModel(id);
      void prepareBrowserModel(local).catch((cause) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        if (!working.current) setError(cause instanceof DOMException && cause.name === "TimeoutError"
          ? `${browserModels[id].name} took too long to download or start. Try again.` : errorText(cause));
      });
    }
  }

  function selectBrowserModel(id: BrowserModelId | null, preload = true) {
    if (working.current || (id === browserSelection && !directModel)) return;
    setDirectModel("");
    setUsingPC(false);
    preparation.current?.controller.abort();
    preparation.current = null;
    browserModel.current?.close();
    browserModel.current = null;
    setBrowserSelection(id);
    setBrowserDevice(null);
    setBrowserLoading("");
    window.localStorage.setItem(browserPreference, id ?? "false");
    setError("");
    if (id && preload) preloadBrowserModel(id);
  }

  async function refreshPC() {
    try {
      const status = await api<typeof pc>("/pc");
      setPC(status);
      setPCError("");
      if (usingPC && !status) selectBrowserModel(null);
    } catch (cause) { setPCError(errorText(cause)); }
  }

  async function pairPC() {
    setPCBusy(true);
    setPCError("");
    try {
      const { code } = await api<{ code: string }>("/pc/pair", "POST");
      setPairCode(code);
    } catch (cause) { setPCError(errorText(cause)); }
    finally { setPCBusy(false); }
  }

  async function unpairPC() {
    setPCBusy(true);
    try {
      await api("/pc", "DELETE");
      if (usingPC) selectBrowserModel(null);
      setPC(null);
      setPCError("");
    } catch (cause) { setPCError(errorText(cause)); }
    finally { setPCBusy(false); }
  }

  async function connectOllama() {
    setConnecting(true);
    setConnectionError("");
    try {
      const names = await installedModels(AbortSignal.timeout(15_000));
      if (!names.length) throw new Error("Ollama is running on this device, but it has no installed local models.");
      if (working.current) return;
      setInstalled(names);
      selectBrowserModel(null);
      setDirectModel(names[0]);
    } catch (cause) {
      setConnectionError(cause instanceof TypeError || (cause instanceof DOMException && cause.name === "TimeoutError")
        ? `Relay couldn’t reach Ollama on this device. Start Ollama here, allow local network access, and set OLLAMA_ORIGINS to ${window.location.origin}.`
        : errorText(cause));
    } finally { setConnecting(false); }
  }

  async function saveComparison(choice: ComparisonChoice) {
    if (working.current || locked || loading) throw new Error("Wait for the current conversation to finish.");
    working.current = true;
    setRunning(true);
    try {
      const thread = await api<Thread>("/conversations/comparison", "POST", {
        ...choice, ...(threadId ? { conversation_id: threadId } : { project_id: project?.id ?? null }),
      });
      const updated = await api<ThreadDetail>(`/conversations/${thread.id}`);
      if (thread.id !== threadId) {
        skipThread.current = thread.id;
        setThread(thread);
      }
      setDetail(updated);
      setCompareOpen(false);
      working.current = false;
      if (choice.source === "browser" && isBrowserModelId(choice.model)) {
        selectBrowserModel(choice.model, false);
      } else if (choice.source === "ollama" && installed.includes(choice.model)) {
        selectBrowserModel(null);
        setDirectModel(choice.model);
      }
      if (draft.trim() === choice.prompt && !pending.length) setDraft("");
      setError(""); setNotice("");
      nearBottom.current = true;
      void refresh();
    } finally {
      working.current = false;
      setRunning(false);
    }
  }

  async function branch(messageId: string) {
    if (!threadId || locked || branching || working.current) return;
    working.current = true;
    setRunning(true); setBranching(true); setError("");
    try {
      const result = await api<Thread>(`/conversations/${threadId}/branches`, "POST", { message_id: messageId });
      setThread(result);
      void refresh();
    } catch (cause) { setError(errorText(cause)); }
    finally { working.current = false; setRunning(false); setBranching(false); }
  }

  function insertTemplate(text: string) {
    const combined = draft ? `${draft}\n\n${text}` : text;
    if (combined.length > 24000) return false;
    setDraft(combined);
    setTemplatesOpen(false);
    requestAnimationFrame(() => input.current?.focus());
    return true;
  }

  async function run(action: Turn["action"], content?: string, messageId?: string, continuing = false) {
    if (working.current || locked || connecting || compareOpen) return;
    if (!canSend) {
      setError(usingPC ? "Your PC is offline. Check the connector and reopen the model picker."
        : browserSelected ? "This browser cannot run Browser AI." : "Choose Browser AI or enable an AI provider.");
      return;
    }
    const local = browserSelection ? (browserModel.current ??= new BrowserModel(browserSelection)) : null;
    const controller = onDevice ? new AbortController() : null;
    browserAbort.current = controller;
    working.current = true; setBusy(true); setRunning(true); setError(""); setNotice(""); setLive(""); setRoute(null);
    setStarted(false); nearBottom.current = true;
    let targetId = threadId;
    let accepted = false;
    let requestOpened = false;
    let device: BrowserDevice | "ollama" | "pc" = usingPC ? "pc" : "ollama";
    let loadMs = 0;
    try {
      if (local && controller) {
        const start = performance.now();
        device = await prepareBrowserModel(local);
        loadMs = Math.round(performance.now() - start);
        controller.signal.throwIfAborted();
      }
      function openNewThread(conversation: Thread) {
        targetId = conversation.id;
        skipThread.current = targetId;
        setThread(conversation);
        setDetail({ conversation, messages: [], summary: "", generation_active: false });
      }
      // Attachments need a conversation ID before upload.
      if (!targetId && (!onDevice || pending.length)) {
        openNewThread(await api<Thread>("/conversations", "POST", { project_id: project?.id || null }));
      }
      const attached: Attachment[] = [];
      if (action === "send") {
        for (const [index, item] of pending.entries()) {
          const saved = item.uploaded || await upload(item.file, project?.id || null, targetId ?? undefined);
          attached.push(saved);
          if (!item.uploaded) setPending((current) => current.map((row, i) => i === index ? { ...row, uploaded: saved } : row));
        }
      }
      const payload: Turn = { action, content, message_id: messageId, document_ids: attached.map((item) => item.id),
        reply_length: length };
      const onEvent = (event: StreamEvent) => {
        if (event.type === "start") {
          if (event.conversation) openNewThread(event.conversation);
          accepted = true; setStarted(true);
          if (action === "send") { setDraft(""); setPending([]); }
          setDetail((old) => {
            if (!old) return old;
            let next = [...old.messages];
            const index = next.findIndex((message) => message.id === messageId);
            if (action === "regenerate" && index !== -1) next = next.slice(0, index + (next[index].role === "user" ? 1 : 0));
            if (action === "edit" && index !== -1) next = [...next.slice(0, index), { ...next[index], content: content || "" }];
            if (action === "send") next.push({ id: "pending-user", role: "user",
              content: content || "Please review the attached documents.", attachments: attached, sources: [], status: "complete" });
            return { ...old, messages: next };
          });
        } else if (event.type === "route") {
          setRoute(event);
          setNotice(event.fallback ? `Switched to ${event.provider} · ${event.model}` : "");
        } else if (event.type === "delta") setLive((current) => current + event.text);
        else if (event.type === "error") setError(event.message);
        else if (event.type === "notice") setNotice(event.message);
        else if (event.type === "done" && event.message) {
          const message = event.message;
          setDetail((old) => old && ({ ...old, messages: [...old.messages, message] }));
          setLive("");
        }
      };
      requestOpened = true;
      if (controller) {
        await generateInBrowser(local ?? directModel, device, targetId, project?.id || null, payload,
          loadMs, continuing, controller.signal, onEvent);
      } else if (targetId) {
        const resume = continuing && continuationProvider;
        const abort = new AbortController();
        streamAbort.current = abort;
        await generate(targetId, { ...payload, automatic: resume ? false : automatic,
          ...(resume ? { provider_id: resume.id, model: lastMessage?.model }
            : automatic ? {} : { provider_id: selected?.id, model: selectedModel?.id }) }, onEvent, abort.signal);
      }
    } catch (cause) {
      if (controller?.signal.aborted && cause === controller.signal.reason) {
        setNotice("Generation stopped.");
      } else {
        setNotice("");
        setError(local && cause instanceof DOMException && cause.name === "TimeoutError"
          ? `${browserModels[local.id].name} took too long to download or start. Try again.`
          : errorText(cause));
      }
    }
    finally {
      if (targetId && requestOpened) {
        try { setDetail(await api<ThreadDetail>(`/conversations/${targetId}`)); }
        catch (cause) { setError((previous) => previous || errorText(cause)); }
      }
      if (accepted || targetId !== threadId) void refresh();
      browserAbort.current = null;
      streamAbort.current = null;
      if (local && !local.ready) setBrowserDevice(null);
      working.current = false;
      setLive(""); setBusy(false); setStarted(false); setStopping(false); setRunning(false);
    }
  }

  async function stop() {
    if (stopping) return;
    if (browserAbort.current) {
      setStopping(true);
      browserAbort.current.abort();
      preparation.current?.controller.abort(browserAbort.current.signal.reason);
      return;
    }
    if (!threadId) return;
    setStopping(true);
    try {
      const result = await api<{ stopping: boolean }>(`/conversations/${threadId}/stop`, "POST");
      if (!result.stopping) setStopping(false);
    } catch (cause) { setError(errorText(cause)); setStopping(false); }
  }

  async function remove() {
    if (!threadId) return;
    setDeleteBusy(true); setDeleteError("");
    try { await api(`/conversations/${threadId}`, "DELETE"); setDeleting(false); deleted(); }
    catch (cause) { setDeleteError(errorText(cause)); }
    finally { setDeleteBusy(false); }
  }

  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); return true; }
    catch { setError("Clipboard access is unavailable."); return false; }
  }
  function scrollDown() { nearBottom.current = true; footer.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }

  return <div className="chat-view">
    <header className="workspace-topbar">
      <Button size="icon" variant="ghost" className="mobile-menu" aria-label="Open navigation" onClick={openMenu}><Menu size={20} /></Button>
      <span className="topbar-icon"><MessageSquare size={17} /></span><span className="topbar-title">{project ? `${project.name} / ${title}` : title}</span>
      <span className="topbar-spacer" />
      {detail?.conversation.parent_id && <Button variant="ghost" size="icon" title="Open original chat"
        aria-label="Open original chat" disabled={locked || branching}
        onClick={() => openConversation(detail.conversation.parent_id!)}><GitBranch size={16} /></Button>}
      <button className="memory-indicator" onClick={showMemory} title="Open memories">
        <span className={user.memory_enabled ? "live-dot" : "off-dot"} />{user.memory_enabled ? "Memory active" : "Memory paused"}
      </button>
      {threadId && !loading && detail && <details className="menu-popover">
        <summary aria-label="Conversation options"><MoreHorizontal size={21} /></summary>
        <div className="popover-content align-right">
          <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); setSummaryOpen(true); }}><Brain size={15} />Conversation summary</button>
          <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); transferContext("export"); }}><Download size={15} />Export context</button>
          <button type="button" disabled={locked || branching} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); transferContext("handoff"); }}><Globe size={15} />Continue on a website</button>
          <button type="button" disabled={locked} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); transferContext("import"); }}><Upload size={15} />Import into chat</button>
          <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); setRenaming(true); }}><Edit3 size={15} />Rename conversation</button>
          <button type="button" disabled={locked} onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); setDeleting(true); }}><Trash2 size={15} />Delete conversation</button>
        </div>
      </details>}
    </header>
    <div className="chat-scroll" ref={scroller} onScroll={() => {
      const el = scroller.current;
      if (!el) return;
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 110;
      setShowBottom(!nearBottom.current);
    }}>
      {loading ? <div className="chat-loading"><Spinner label="Loading conversation…" /></div> :
        !messages.length && !busy ? <div className="chat-welcome">
          <div className="hero-mark-wrap"><Mark className="hero-mark" /></div>
          <h1>{project ? `What’s next for ${project.name}?` : `How can I help, ${user.name.split(/\s+/)[0]}?`}</h1>
          <p>{project ? "Start a conversation with this project’s instructions, memory, and files." :
            "Chat with Browser AI or a connected provider. Relay carries your context across conversations."}</p>
          <div className="prompt-grid">{prompts.map((prompt) => <button type="button" key={prompt.title} className="prompt-card"
            onClick={() => {
              setDraft(prompt.text);
              requestAnimationFrame(() => {
                input.current?.focus();
                if (prompt.focusEnd) input.current?.setSelectionRange(prompt.text.length, prompt.text.length);
              });
              if (prompt.attach) fileInput.current?.click();
            }}><span>{prompt.icon}</span>{prompt.title}<ArrowRight className="prompt-arrow" size={15} /></button>)}</div>
        </div> : <div className="message-list">
          {messages.map((message, index) => <MessageBody key={message.id} message={message} busy={locked || branching} last={index === messages.length - 1}
            onCopy={copy} showDocument={setPreview} onEdit={message.role === "user" ? () => setEditing(message) : undefined}
            onBranch={threadId && message.id !== "pending-user" ? () => void branch(message.id) : undefined}
            onContinue={index === messages.length - 1 && canContinue ? () => void run("send", continuePrompt, undefined, true) : undefined}
            onRegenerate={message.role === "user" || messages[index - 1]?.role === "user"
              ? () => void run("regenerate", undefined, message.id) : undefined} />)}
          {live && <MessageBody message={{ id: "live", role: "assistant", content: live, status: "complete",
            provider: route?.provider, model: route?.model, sources: [], attachments: [] }} live busy last={false} onCopy={copy} showDocument={setPreview} />}
          {locked && !live && <Spinner label={started || remote ? "Waiting for the model…" : "Preparing your message…"} />}
        </div>}
      <div ref={footer} />
    </div>
    <div className="composer-dock">
      {showBottom && <Button size="icon" variant="secondary" className="jump-bottom" aria-label="Scroll to latest message" onClick={scrollDown}><ArrowDown size={17} /></Button>}
      <div className="composer-wrap">
        <FormError value={error} />
        {browserSelected && browserLoading && <div className="route-note" role="status">{browserLoading}</div>}
        {notice && <div className="route-note" role="status"><GitBranch size={15} />{notice}</div>}
        {!activeProviders.length && !onDevice && <div className="provider-hint"><CircleHelp size={15} />
          <button type="button" title={`First use downloads ${browserInfo.download}`}
            onClick={() => selectBrowserModel(defaultBrowserModel)}>Use Browser AI <ArrowRight size={14} /></button>
          <button type="button" onClick={showProviders}>Connect a model</button>
          <button type="button" onClick={showWebsites}>Open AI websites</button></div>}
        {browserSelected && !busy && !messages.length && <div className="provider-hint"><Cpu size={15} />
          {canSend ? `First use downloads ${browserInfo.download}.${browserInfo.gpuOnly ? " Requires a WebGPU-capable browser and GPU." : ""}`
            : "Browser AI is unavailable in this browser."}</div>}
        <form className="composer" onSubmit={(event: FormEvent) => { event.preventDefault(); if (draft.trim() || pending.length) void run("send", draft.trim()); }}>
          <div className="composer-files">{pending.map((item, i) => <span className="attachment-chip" key={`${item.file.name}-${i}`}>
            <FileText size={14} />{item.file.name}<button type="button" aria-label={`Remove ${item.file.name}`} disabled={busy}
              onClick={() => setPending((current) => current.filter((_, index) => index !== i))}><X size={14} /></button></span>)}</div>
          <textarea ref={input} rows={1} aria-label="Message Relay" value={draft} maxLength={24000}
            placeholder="Message Relay…" disabled={loading || locked || branching} onChange={(event) => setDraft(event.target.value)}
            onFocus={() => { if (browserSelection) preloadBrowserModel(browserSelection); }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (draft.trim() || pending.length) void run("send", draft.trim());
              }
            }} />
          <div className="composer-actions">
            <input className="visually-hidden" ref={fileInput} type="file" accept={acceptedFiles} multiple
              aria-label="Attach files" onChange={(event) => addFiles(event.target.files)} tabIndex={-1} />
            <Button variant="ghost" size="icon" type="button" title="Attach documents" aria-label="Attach documents"
              disabled={locked || loading} onClick={() => fileInput.current?.click()}><Paperclip size={18} /></Button>
            <Button variant="ghost" size="icon" type="button" title="Prompt templates" aria-label="Prompt templates"
              disabled={locked || loading || branching} onClick={() => setTemplatesOpen(true)}><FileText size={17} /></Button>
            <div className="composer-divider" />
            <details className="menu-popover model-popover" onToggle={(event) => {
              if (event.currentTarget.open) void refreshPC();
            }}>
              <summary aria-label="Model and provider selection" title={browserSelected ? `In this browser · ${browserInfo.name}`
                : directModel ? `Ollama on ${usingPC ? "my PC" : "this device"} · ${directModel}` : undefined}>
                {onDevice ? <Cpu size={17} /> : <GitBranch size={17} />}
                <span>{directModel || (browserSelected ? `${browserInfo.name}${browserDevice
                  ? ` · Ready (${browserDevice === "webgpu" ? "GPU" : "CPU"})` : browserLoading ? " · Loading" : ""}`
                  : automatic ? "Auto routing" : selectedModel?.id || "Choose model")}</span><ChevronDown size={14} /></summary>
              <div className="popover-content model-menu">
                <label>Model source<select aria-label="Model source" className="field-input" value={usingPC ? "pc" : directModel ? "ollama" : browserSelection ?? "provider"}
                  disabled={locked || connecting} onChange={(event) => {
                    const value = event.target.value;
                    if (value === "pc" && pc?.online) {
                      selectBrowserModel(null);
                      setUsingPC(true);
                      setDirectModel(pc.models[0]);
                    } else if (value === "ollama") {
                      selectBrowserModel(null);
                      setDirectModel(installed[0]);
                    } else selectBrowserModel(isBrowserModelId(value) ? value : null);
                  }}>
                  <option value="provider">Connected providers</option>
                  {pc && <option value="pc" disabled={!pc.online}>Ollama on my PC{pc.online ? "" : " (offline)"}</option>}
                  {!!installed.length && <option value="ollama">Ollama on this device</option>}
                  <optgroup label="In this browser">
                    {Object.entries(browserModels).map(([id, model]) => <option key={id} value={id}>
                      {model.name}{model.gpuOnly ? " (WebGPU)" : ""}
                    </option>)}
                  </optgroup>
                </select></label>
                {directModel ? <label>{usingPC ? "PC model" : "Local model"}<select className="field-input" value={directModel} disabled={locked}
                  onChange={(event) => setDirectModel(event.target.value)}>
                  {(usingPC ? pc?.models : installed)?.map((name) => <option key={name} value={name}>{name}</option>)}
                </select></label> : browserSelected ? <>
                  <small className="browser-model-hint">{canSend
                    ? `Runs on this device without an API key. First use downloads ${browserInfo.download}.`
                    : "Update your browser to use Browser AI."}</small>
                </> : <>
                  <label className="settings-toggle"><span><strong>Automatic routing</strong><small>Use provider priority and availability</small></span>
                    <input type="checkbox" aria-label="Automatic routing" className="switch" checked={automatic} disabled={locked}
                      onChange={(event) => setAutomatic(event.target.checked)} /></label>
                  {!automatic && <>
                    <label>Provider<select aria-label="Provider" className="field-input" value={selected?.id || ""} disabled={locked}
                      onChange={(event) => { setProviderId(event.target.value); setModelId(""); }}>
                      {!activeProviders.length && <option value="">No enabled providers</option>}
                      {activeProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                    </select></label>
                    <label>Model<select aria-label="Model" className="field-input" value={selectedModel?.id || ""} disabled={locked}
                      onChange={(event) => setModelId(event.target.value)}>
                      {selected?.models.map((model) => <option key={model.id} value={model.id}>{model.id}</option>)}
                    </select></label>
                  </>}
                </>}
                {!installed.length ? <>
                  <button type="button" disabled={locked || connecting} onClick={() => void connectOllama()}>
                    <Cpu size={16} />{connecting ? "Checking Ollama…" : "Connect local Ollama"}
                  </button>
                  <small className="browser-model-hint">Ollama must be running on this device.</small>
                  <FormError value={connectionError} />
                  {connectionError && !browserSelected && supportsBrowserAI() && <button type="button"
                    disabled={locked || connecting} onClick={() => {
                      setConnectionError("");
                      selectBrowserModel(defaultBrowserModel);
                    }}>Use Browser AI instead</button>}
                </> : <button type="button" disabled={locked} onClick={() => {
                  setInstalled([]); if (!usingPC) setDirectModel(""); setConnectionError("");
                }}>Disconnect local Ollama</button>}
                {pc ? <>
                  <small className="browser-model-hint" role="status">{pc.online ? "PC online" : "PC offline. Check the connector."}</small>
                  <button type="button" disabled={locked || pcBusy} onClick={() => void unpairPC()}>Unpair PC</button>
                </> : <button type="button" disabled={locked || pcBusy} onClick={() => void pairPC()}>Pair my PC</button>}
                <FormError value={pcError} />
                <button type="button" disabled={locked || loading || connecting || !!browserLoading || (!supportsBrowserAI() && installed.length < 2)}
                  onClick={(event) => {
                    event.currentTarget.closest("details")?.removeAttribute("open");
                    browserModel.current?.close(); setBrowserDevice(null);
                    setCompareOpen(true);
                  }}><GitBranch size={16} />Compare models</button>
              </div>
            </details>
            <span className="topbar-spacer" />
            <select className="reply-length" aria-label="Reply length" value={length ?? ""} disabled={locked}
              onChange={(event) => setLength((event.target.value || undefined) as ReplyLength | undefined)}>
              {!localOnly && <option value="">Default</option>}
              <option value="quick">Quick</option><option value="standard">Standard</option><option value="detailed">Detailed</option>
            </select>
            {locked ? <Button type="button" size="icon" className="send-button" title="Stop generation" aria-label="Stop generation"
              disabled={stopping || !(started || remote || onDevice)} onClick={() => void stop()}><Square size={16} fill="currentColor" /></Button> :
              <Button type="submit" size="icon" className="send-button" title="Send message" aria-label="Send message"
                disabled={loading || connecting || !canSend || !(draft.trim() || pending.length)}><ArrowUp size={20} /></Button>}
          </div>
        </form>
      </div>
    </div>
    {pairCode && <Modal title="Pair my PC" close={() => { setPairCode(""); void refreshPC(); }}
      description="On your PC, start Ollama and run the connector in the Relay project folder. Paste this one-time code into its terminal within five minutes. Keep the connector running.">
      <div className="editor-form">
        <code>{navigator.userAgent.includes("Windows") ? ".\\.venv\\Scripts\\python.exe" : "python"} scripts/relay-pc.py{window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost" ? " --local" : ""}</code>
        <label>Pairing code<Input readOnly value={pairCode} onFocus={(event) => event.currentTarget.select()} /></label>
        <small>Devices signed in to this account can send chat context to your PC through Relay.</small>
        <Button onClick={() => { setPairCode(""); void refreshPC(); }}>Done</Button>
      </div>
    </Modal>}
    {compareOpen && <CompareModels installed={installed} initial={draft} length={length ?? "quick"}
      save={saveComparison} close={() => setCompareOpen(false)} />}
    {editing && <Modal title="Edit and resend" description="Resending replaces later messages and removes memories learned from the replaced turns." close={() => setEditing(null)}>
      <form className="editor-form" onSubmit={(event) => {
        event.preventDefault(); const text = String(new FormData(event.currentTarget).get("content")).trim();
        if (text) { setEditing(null); void run("edit", text, editing.id); }
      }}><label>Message<Textarea name="content" rows={5} defaultValue={editing.content} required maxLength={24000} /></label>
        <div className="form-actions"><Button type="button" variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
          <Button type="submit"><ArrowUp size={16} />Resend</Button></div></form>
    </Modal>}
    {templatesOpen && <PromptTemplates close={() => setTemplatesOpen(false)} insert={insertTemplate} />}
    {renaming && threadId && <RenameForm id={threadId} title={title} close={() => setRenaming(false)}
      saved={(next) => { setRenaming(false); setDetail((old) => old && ({ ...old, conversation: { ...old.conversation, title: next } })); void refresh(); }} />}
    {deleting && <Confirm title="Delete conversation?" description="This removes its messages, chat attachments, and linked memories learned in this chat."
      busy={deleteBusy} error={deleteError} onConfirm={() => void remove()} close={() => { if (!deleteBusy) setDeleting(false); }} />}
    {summaryOpen && <Modal title="Conversation summary" close={() => setSummaryOpen(false)}>
      <p className="summary-text">{detail?.summary || "Relay summarizes earlier messages as the conversation grows."}</p></Modal>}
    {preview && <DocumentPreview document={preview} close={() => setPreview(null)} />}
  </div>;
}
