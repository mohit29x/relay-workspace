"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, Brain, Cable, Folder } from "lucide-react";
import { api, errorText, type User } from "@/lib/api";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { FormError, Mark } from "./shared";

export function AuthView({ allowRegistration, onLogin }: { allowRegistration: boolean; onLogin: (user: User) => void }) {
  const [register, setRegister] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const credentials = { email: String(fields.get("email")).trim(), password: fields.get("password") };
      const data = register ? { ...credentials, name: fields.get("name") } : credentials;
      onLogin(await api<User>(register ? "/auth/register" : "/auth/login", "POST", data));
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }

  return <main className="auth-shell">
    <section className="auth-story">
      <div className="wordmark"><Mark /> <span>Relay</span></div>
      <div className="auth-intro">
        <h1>Switch models.<br /><em>Keep the context.</em></h1>
        <p>Work with your AI providers in one place, with shared memory and project knowledge that carry across conversations.</p>
        <div className="auth-features">
          <span><Cable size={18} /> Your choice of AI providers</span>
          <span><Brain size={18} /> Shared memory across models</span>
          <span><Folder size={18} /> Conversations and files by project</span>
        </div>
      </div>
    </section>
    <section className="auth-form-wrap">
      <form className="auth-form" onSubmit={submit}>
        <h2>{register ? "Create your account" : "Sign in to Relay"}</h2>
        <p>{register ? "Set up your personal AI workspace." : "Access your conversations, projects, and memory."}</p>
        {register && <label>Name<Input name="name" autoComplete="name" required maxLength={100} placeholder="Your name" /></label>}
        <label>Email<Input type="email" name="email" autoComplete="email" required maxLength={254} placeholder="you@example.com" /></label>
        <label>Password<Input type="password" name="password" autoComplete={register ? "new-password" : "current-password"}
          required minLength={register ? 12 : 1} maxLength={256} placeholder={register ? "At least 12 characters" : "Your password"} /></label>
        <FormError value={error} />
        <Button disabled={busy} type="submit">{busy ? "Please wait…" : register ? "Create account" : "Sign in"}<ArrowRight size={17} /></Button>
        {allowRegistration && <div className="auth-switch">{register ? "Already have an account?" : "New to Relay?"}{" "}
          <button type="button" disabled={busy} onClick={() => { setRegister(!register); setError(""); }}>
            {register ? "Sign in" : "Create an account"}
          </button>
        </div>}
      </form>
    </section>
  </main>;
}
