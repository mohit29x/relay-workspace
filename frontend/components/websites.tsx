"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Download, Edit3, ExternalLink, Globe, Plus, Trash2, Upload } from "lucide-react";
import { api, errorText } from "@/lib/api";
import { hostnameOf, suggestedWebsites, type TransferKind, type Website, type WebsiteInput } from "@/lib/external";
import { Confirm, FormError, Modal, Spinner } from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Draft = WebsiteInput & { id?: string };

function WebsiteForm({ draft, close, saved }: { draft: Draft; close: () => void; saved: (site: Website) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true); setError("");
    try {
      const path = draft.id ? `/ai-websites/${draft.id}` : "/ai-websites";
      saved(await api<Website>(path, draft.id ? "PUT" : "POST", {
        name: String(form.get("name")), url: String(form.get("url")),
      }));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  return <Modal title={draft.id ? "Edit website" : "Add website"} close={() => { if (!busy) close(); }}>
    <form className="editor-form" onSubmit={(event) => void submit(event)}>
      <label>Website name<Input name="name" defaultValue={draft.name} maxLength={100} required disabled={busy} /></label>
      <label>Website URL<Input name="url" type="url" defaultValue={draft.url} maxLength={2048} placeholder="https://" required disabled={busy} /></label>
      <FormError value={error} />
      <div className="form-actions"><Button disabled={busy}>{busy ? "Saving…" : "Save website"}</Button></div>
    </form>
  </Modal>;
}

function OpenWebsite({ site }: { site: WebsiteInput }) {
  return <Button asChild size="sm" variant="secondary">
    <a href={site.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${site.name}`}>
      Open<ExternalLink size={14} />
    </a>
  </Button>;
}

export function WebsitesPanel({ transfer, running }: { transfer: (mode: TransferKind) => void; running: boolean }) {
  const [sites, setSites] = useState<Website[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<Website | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  useEffect(() => {
    let active = true;
    api<Website[]>("/ai-websites").then((result) => { if (active) setSites(result); })
      .catch((cause) => { if (active) setLoadError(errorText(cause)); });
    return () => { active = false; };
  }, [reload]);

  async function remove() {
    if (!removing) return;
    setDeleteBusy(true); setDeleteError("");
    try {
      await api(`/ai-websites/${removing.id}`, "DELETE");
      setSites((current) => current?.filter(({ id }) => id !== removing.id) || []);
      setRemoving(null);
    } catch (cause) { setDeleteError(errorText(cause)); }
    finally { setDeleteBusy(false); }
  }

  const suggestions = suggestedWebsites.filter(({ url }) => !sites?.some((site) => site.url === url));
  return <section className="panel-view">
    <div className="panel-heading">
      <div><h1>AI websites</h1><p>Open your preferred AI sites and move conversations through Relay.</p></div>
      <Button onClick={() => setDraft({ name: "", url: "" })} disabled={!sites}><Plus size={17} />Add website</Button>
    </div>
    <div className="settings-card website-transfer">
      <div><h2>Context transfer</h2><p>Copy context into a website, then paste the reply back into Relay.</p></div>
      <div className="row-actions">
        <Button size="sm" variant="secondary" onClick={() => transfer("export")}><Download size={15} />Export context</Button>
        <Button size="sm" variant="secondary" disabled={running} onClick={() => transfer("import")}><Upload size={15} />Import context</Button>
      </div>
    </div>
    <div className="subsection-head"><h2>Saved websites</h2></div>
    {loadError ? <div className="editor-form">
      <FormError value={loadError} />
      <Button variant="secondary" onClick={() => { setLoadError(""); setReload((value) => value + 1); }}>Try again</Button>
    </div> : !sites ? <Spinner label="Loading websites…" /> : sites.length ? <div className="data-list">
      {sites.map((site) => <div className="data-row" key={site.id}>
        <span className="entity-icon"><Globe size={17} /></span>
        <span className="row-link"><strong>{site.name}</strong><small>{hostnameOf(site.url)}</small></span>
        <div className="row-actions">
          <OpenWebsite site={site} />
          <Button size="icon" variant="ghost" aria-label={`Edit ${site.name}`} onClick={() => setDraft(site)}><Edit3 size={15} /></Button>
          <Button size="icon" variant="ghost" aria-label={`Remove ${site.name}`} onClick={() => { setRemoving(site); setDeleteError(""); }}>
            <Trash2 size={15} />
          </Button>
        </div>
      </div>)}
    </div> : <p className="section-note">Save a website to find it here next time.</p>}
    {!!suggestions.length && <>
      <div className="subsection-head"><h2>Suggested websites</h2></div>
      <div className="entity-grid">{suggestions.map((site) => <article key={site.url} className="entity-card">
        <div className="entity-head"><h2>{site.name}</h2><span className="entity-icon"><Globe size={17} /></span></div>
        <div className="entity-actions">
          <OpenWebsite site={site} />
          <Button size="sm" variant="ghost" aria-label={`Save ${site.name}`} disabled={!sites} onClick={() => setDraft(site)}>
            <Plus size={15} />Save
          </Button>
        </div>
      </article>)}</div>
    </>}
    {draft && <WebsiteForm draft={draft} close={() => setDraft(null)} saved={(site) => {
      setSites((current) => [...(current || []).filter(({ id }) => id !== site.id), site]
        .sort((a, b) => a.name.localeCompare(b.name)));
      setDraft(null);
    }} />}
    {removing && <Confirm title={`Remove ${removing.name}?`} description="Remove this link from your saved websites."
      busy={deleteBusy} error={deleteError} onConfirm={() => void remove()} close={() => { if (!deleteBusy) setRemoving(null); }} />}
  </section>;
}
