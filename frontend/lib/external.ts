import type { MemoryInput, Message } from "./api";

export type WebsiteInput = { name: string; url: string };
export type Website = WebsiteInput & { id: string };
export type TransferKind = "export" | "import" | "handoff";

export type ContextArchive = {
  format: "relay-context";
  version: 1;
  title: string;
  notes?: string;
  messages: Pick<Message, "role" | "content" | "status">[];
  memories?: Omit<MemoryInput, "project_id">[];
  truncated?: boolean;
};

export const suggestedWebsites: WebsiteInput[] = [
  { name: "ChatGPT", url: "https://chatgpt.com/" },
  { name: "Claude", url: "https://claude.ai/new" },
  { name: "Gemini", url: "https://gemini.google.com/app" },
];

export function hostnameOf(url: string) {
  try { return new URL(url).hostname; }
  catch { return url; }
}

export function contextText(archive: ContextArchive) {
  const sections = [`# ${archive.title}`];
  if (archive.notes) sections.push(`## Conversation notes\n\n${archive.notes}`);
  if (archive.memories?.length) sections.push(`## Saved memories\n\n${archive.memories.map((memory) =>
    `- **${memory.title}** (${memory.category}) — ${memory.content}`).join("\n")}`);
  if (archive.messages.length) sections.push("## Conversation history", ...archive.messages.map((message) =>
    `### ${message.role === "user" ? "User" : "Assistant"}${message.status === "complete" ? "" : ` (${message.status})`}\n\n${message.content}`));
  return sections.join("\n\n");
}
