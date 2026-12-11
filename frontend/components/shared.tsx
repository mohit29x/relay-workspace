"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { LoaderCircle, X } from "lucide-react";
import { Button } from "./ui/button";

export function Mark({ className = "" }: { className?: string }) {
  return <span className={`relay-mark ${className}`} aria-hidden="true">
    <i /><i /><i /><i />
  </span>;
}

export function Spinner({ label = "Loading…" }: { label?: string }) {
  return <span className="loading" role="status"><LoaderCircle className="spin" size={17} />{label}</span>;
}

export function Empty({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return <div className="empty-state"><span className="empty-icon">{icon}</span><h2>{title}</h2><p>{text}</p>{action}</div>;
}

export function Modal({ title, description, children, close, wide = false }:
  { title: string; description?: string; children: ReactNode; close: () => void; wide?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className={`dialog ${wide ? "dialog-wide" : ""}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <section className="dialog-inner">
      <div className="dialog-head">
        <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
        <Button type="button" size="icon" variant="ghost" aria-label="Close dialog" onClick={close}><X size={18} /></Button>
      </div>
      {children}
    </section>
  </dialog>;
}

export function FormError({ value }: { value: string }) {
  return value ? <div className="form-error" role="alert">{value}</div> : null;
}

export function Confirm({ title, description, busy, onConfirm, close, error = "" }:
  { title: string; description: string; busy: boolean; onConfirm: () => void; close: () => void; error?: string }) {
  return <Modal title={title} description={description} close={close}>
    <FormError value={error} />
    <div className="form-actions">
      <Button variant="secondary" onClick={close} disabled={busy}>Cancel</Button>
      <Button variant="danger" onClick={onConfirm} disabled={busy}>{busy ? "Working…" : "Confirm"}</Button>
    </div>
  </Modal>;
}
