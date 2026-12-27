"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Copy, Download, ExternalLink, Upload } from "lucide-react";
import { api, errorText, type Project, type Thread } from "@/lib/api";
import { contextText, hostnameOf, suggestedWebsites, type ContextArchive, type Website } from "@/lib/external";
import { FormError, Modal } from "./shared";
import { Button } from "./ui/button";
import { Input, Textarea } from "./ui/input";

type Destinations = { threads: Thread[]; projects: Project[]; current?: Thread | null; close: () => void };

function threadLabel(thread: Thread, projects: Project[]) {
  const project = projects.find(({ id }) => id === thread.project_id);
  return project ? `${project.name} / ${thread.title}` : thread.title;
}

export function ContextExport({ threads, projects, current, close, handoff }: Destinations & {
  handoff?: (thread: Thread, website: string) => void;
}) {
  const [selected, setSelected] = useState(current?.id || threads[0]?.id || "");
  const [archive, setArchive] = useState<ContextArchive | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [websites, setWebsites] = useState<Website[]>([]);
  const [websiteUrl, setWebsiteUrl] = useState<string | null>(null);
  const [websiteError, setWebsiteError] = useState("");
  const preview = archive ? contextText(archive) : "";
  const destinations = [...websites, ...suggestedWebsites.filter((site) => !websites.some(({ url }) => url === site.url))];
  const website = destinations.find((site) => site.url === websiteUrl) || destinations[0];
  const conversation = threads.find((thread) => thread.id === selected);
  const isHandoff = Boolean(handoff);

  useEffect(() => {
    if (!isHandoff) return;
    let active = true;
    api<Website[]>("/ai-websites").then((rows) => {
      if (active) setWebsites(rows);
    }).catch((cause) => { if (active) setWebsiteError(errorText(cause)); });
    return () => { active = false; };
  }, [isHandoff]);

  function clearPreview() { setArchive(null); setCopied(false); setError(""); }

  async function load(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || busy) return;
    const form = new FormData(event.currentTarget);
    const query = new URLSearchParams({
      include_memories: String(form.has("memories")), include_project: String(form.has("project")),
    });
    clearPreview(); setBusy(true);
    try { setArchive(await api<ContextArchive>(`/conversations/${selected}/context?${query}`)); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function copy() {
    try { await navigator.clipboard.writeText(preview); setCopied(true); setError(""); }
    catch { setError("Clipboard access is unavailable. Select and copy the preview."); }
  }

  function download() {
    if (!archive) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "relay-context.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <Modal title={handoff ? "Continue on a website" : "Export context"} description={handoff
    ? "Review and copy context, open your website, and return here to import its reply."
    : "Review your context, then copy it into an AI website or save it as a Relay archive."} wide close={close}>
    {handoff && <div className="editor-form context-handoff">
      <label>AI website<select className="field-input" value={website?.url ?? ""} onChange={(event) => setWebsiteUrl(event.target.value)}>
        {destinations.map((site) => <option key={site.url} value={site.url}>{site.name} · {hostnameOf(site.url)}</option>)}
      </select></label>
      <FormError value={websiteError} />
    </div>}
    <form className="editor-form" onSubmit={load} onChange={clearPreview}>
      <label>Conversation<select className="field-input" value={selected} disabled={busy}
        onChange={(event) => setSelected(event.target.value)}>
        {!threads.length && <option value="">No conversations available</option>}
        {threads.map((item) => <option key={item.id} value={item.id}>{threadLabel(item, projects)}</option>)}
      </select></label>
      <label className="check-label"><input type="checkbox" name="memories" disabled={busy} />Include saved memories in this scope</label>
      <label className="check-label"><input type="checkbox" name="project" disabled={busy} />Include project instructions</label>
      <div className="form-actions"><Button disabled={!selected || busy}>{busy ? "Loading context…" : "Preview context"}</Button></div>
    </form>
    {archive && <div className="editor-form context-preview">
      <label>Context preview<Textarea rows={9} value={preview} readOnly /></label>
      <small className="section-note">{archive.truncated
        ? "This preview includes recent history within the export limit. Attached files are excluded."
        : "Attached files are excluded."}</small>
      <div className="form-actions">
        {!handoff && <Button type="button" variant="secondary" onClick={download}><Download size={16} />Download JSON</Button>}
        <Button type="button" onClick={() => void copy()}><Copy size={16} />Copy context</Button>
        {handoff && website && conversation && <>
          <Button asChild variant="secondary"><a href={website.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={16} />Open {website.name}
          </a></Button>
          <Button type="button" variant="secondary" onClick={() => handoff(conversation, website.name)}>
            <Upload size={16} />Import reply
          </Button>
        </>}
      </div>
      {copied && <span role="status" className="saved-message">Context copied.</span>}
    </div>}
    <FormError value={error} />
  </Modal>;
}

export function ContextImport({ threads, projects, current, close, saved, sourceName }: Destinations & {
  saved: (thread: Thread) => void; sourceName?: string;
}) {
  const [format, setFormat] = useState<"paste" | "archive">("paste");
  const [destination, setDestination] = useState(current?.id || "");
  const [project, setProject] = useState(current?.project_id || "");
  const [archiveText, setArchiveText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function loadFile(file?: File) {
    if (!file) return;
    setError("");
    if (file.size > 256 * 1024) { setError("Choose a Relay archive smaller than 256 KiB."); return; }
    try { setArchiveText(await file.text()); }
    catch { setError("The archive file could not be read."); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const source = String(form.get("source") || "").trim();
    let archive: unknown;
    if (format === "archive") {
      try { archive = JSON.parse(archiveText); }
      catch { setError("Enter valid Relay context JSON or choose a Relay archive file."); return; }
    } else {
      const prompt = String(form.get("prompt") || "").trim();
      const reply = String(form.get("reply") || "");
      if (!reply.trim()) { setError("Paste the reply you want to save."); return; }
      const title = String(form.get("title") || "").trim() || (prompt ? prompt.slice(0, 90) : "Imported conversation");
      const messages: ContextArchive["messages"] = [{ role: "assistant", content: reply, status: "complete" }];
      if (prompt) messages.unshift({ role: "user", content: prompt, status: "complete" });
      archive = { format: "relay-context", version: 1, title, messages };
    }
    setBusy(true); setError("");
    const body = {
      archive, conversation_id: destination || null, project_id: destination ? null : project || null,
      source: source || null, restore_memories: format === "archive" && form.has("memories"),
    };
    if (new TextEncoder().encode(JSON.stringify(body)).length > 256 * 1024) {
      setBusy(false);
      setError("This import exceeds the 256 KiB request limit. Shorten the message or archive and try again.");
      return;
    }
    try {
      saved(await api<Thread>("/context/import", "POST", body));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  return <Modal title="Import context" description="Paste a reply from an AI website or restore a Relay context archive." wide
    close={() => { if (!busy) close(); }}>
    <form className="editor-form" onSubmit={(event) => void submit(event)}>
      <div className="form-grid">
        <label>Import format<select className="field-input" value={format} disabled={busy} onChange={(event) => {
          setFormat(event.target.value === "archive" ? "archive" : "paste"); setError("");
        }}>
          <option value="paste">Pasted reply</option><option value="archive">Relay JSON</option>
        </select></label>
        <label>Import into<select className="field-input" value={destination} disabled={busy}
          onChange={(event) => setDestination(event.target.value)}>
          <option value="">New conversation</option>
          {threads.map((item) => <option key={item.id} value={item.id}>{threadLabel(item, projects)}</option>)}
        </select></label>
      </div>
      {!destination && <label>Project<select className="field-input" value={project} disabled={busy} onChange={(event) => setProject(event.target.value)}>
        <option value="">Personal workspace</option>
        {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
      {format === "paste" ? <>
        {!destination && <label>Conversation title<Input name="title" maxLength={100} disabled={busy} /></label>}
        <label>Website name <small>Optional source label</small><Input name="source" list="import-website-names"
          defaultValue={sourceName} maxLength={100} disabled={busy} /></label>
        <datalist id="import-website-names">{suggestedWebsites.map(({ name }) => <option key={name} value={name} />)}</datalist>
        <label>Your prompt <small>Optional</small><Textarea name="prompt" rows={2} maxLength={24000} disabled={busy} /></label>
        <label>Website reply<Textarea name="reply" rows={6} maxLength={80000} required disabled={busy} /></label>
      </> : <>
        <label>Relay archive file<Input type="file" accept=".json,application/json" disabled={busy}
          onChange={(event) => void loadFile(event.target.files?.[0])} /></label>
        <label>Relay context JSON<Textarea rows={7} value={archiveText} maxLength={262144} disabled={busy} required
          onChange={(event) => setArchiveText(event.target.value)} /></label>
        <label className="check-label"><input name="memories" type="checkbox" disabled={busy} />Save archived memories in the destination scope</label>
      </>}
      <FormError value={error} />
      <div className="form-actions"><Button disabled={busy}><Upload size={16} />{busy ? "Importing…" : "Import context"}</Button></div>
    </form>
  </Modal>;
}
