"use client";

import { useEffect, useState, type FormEvent } from "react";
import { api, errorText } from "@/lib/api";
import { FormError, Modal, Spinner } from "./shared";
import { Button } from "./ui/button";
import { Input, Textarea } from "./ui/input";

type Template = { id: string; title: string; content: string };
const placeholder = /\{([a-zA-Z][a-zA-Z0-9_-]{0,39})\}/g;

export function PromptTemplates({ close, insert }: { close: () => void; insert: (text: string) => boolean }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState<Template | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = templates?.find((item) => item.id === selected);
  const fields = [...new Set(Array.from(current?.content.matchAll(placeholder) || [], (match) => match[1]))];

  useEffect(() => {
    let active = true;
    api<Template[]>("/prompt-templates").then((rows) => {
      if (active) { setTemplates(rows); setSelected(rows[0]?.id || ""); }
    }).catch((cause) => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || busy) return;
    const fields = new FormData(event.currentTarget);
    const payload = { title: String(fields.get("title")).trim(), content: String(fields.get("content")).trim() };
    setBusy(true); setError("");
    try {
      const saved = await api<Template>(editing.id ? `/prompt-templates/${editing.id}` : "/prompt-templates",
        editing.id ? "PUT" : "POST", payload);
      setTemplates((rows) => [...(rows || []).filter((item) => item.id !== saved.id), saved]
        .sort((a, b) => a.title.localeCompare(b.title)));
      setSelected(saved.id); setEditing(null);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!current || busy) return;
    setBusy(true); setError("");
    try {
      await api(`/prompt-templates/${current.id}`, "DELETE");
      const remaining = templates?.filter((item) => item.id !== current.id) || [];
      setTemplates(remaining); setSelected(remaining[0]?.id || ""); setDeleting(false);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  function useTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current) return;
    const form = new FormData(event.currentTarget);
    const text = current.content.replace(placeholder, (_, key: string) => String(form.get(key) || ""));
    if (!insert(text)) setError("The template and your draft exceed the message length limit.");
  }

  return <Modal title="Prompt templates" wide close={() => { if (!busy) close(); }}>
    {editing ? <form key={editing.id} className="editor-form" onSubmit={(event) => void save(event)}>
      <label>Template title<Input name="title" required maxLength={100} defaultValue={editing.title} disabled={busy} /></label>
      <label>Template text<Textarea name="content" required rows={6} maxLength={6000} defaultValue={editing.content} disabled={busy} />
        <small>Use placeholders such as {"{goal}"} to fill in when you insert the template.</small>
      </label>
      <div className="form-actions">
        <Button type="button" variant="secondary" disabled={busy} onClick={() => { setEditing(null); setError(""); }}>Cancel</Button>
        <Button disabled={busy}>Save template</Button>
      </div>
    </form> : deleting ? <div className="editor-form">
      <p>Delete {current?.title}?</p>
      <div className="form-actions">
        <Button variant="secondary" disabled={busy} onClick={() => { setDeleting(false); setError(""); }}>Cancel</Button>
        <Button variant="danger" disabled={busy} onClick={() => void remove()}>Delete template</Button>
      </div>
    </div> : templates ? <div className="editor-form">
      {templates.length ? <label>Template<select className="field-input" value={selected} onChange={(event) => {
        setSelected(event.target.value); setError("");
      }}>{templates.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
        : <p className="section-note">Save a prompt to reuse it in any chat.</p>}
      <div className="row-actions">
        <Button variant="secondary" onClick={() => { setEditing({ id: "", title: "", content: "" }); setError(""); }}>New template</Button>
        {current && <><Button variant="ghost" onClick={() => { setEditing(current); setError(""); }}>Edit template</Button>
          <Button variant="ghost" onClick={() => { setDeleting(true); setError(""); }}>Delete template</Button></>}
      </div>
      {current && <form key={current.id} className="editor-form" onSubmit={useTemplate}>
        <label>Preview<Textarea rows={4} value={current.content} readOnly /></label>
        {fields.map((field) => <label key={field}>{field}<Input name={field} required maxLength={24000} /></label>)}
        <div className="form-actions"><Button>Insert into draft</Button></div>
      </form>}
    </div> : !error && <Spinner label="Loading templates…" />}
    <FormError value={error} />
  </Modal>;
}
