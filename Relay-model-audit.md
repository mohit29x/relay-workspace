# Relay model features audit

28 December 2026 · Local Windows installation · Base commit `3d92c1c`

## Results

| Feature | What I checked | Result |
| --- | --- | --- |
| Model location and connection feedback | Browser models have an **In this browser** group. Local Ollama distinguishes an unreachable service from a running service with no models. The fallback selects Browser AI. | Passed |
| PC pairing | Two independent logins, a phone-sized browser, a real connector, three installed Qwen models, reload, and revocation. | Passed locally |
| Use this answer | Comparison results stay in the dialog until selected. Relay saves the prompt and chosen answer together, keeps the timing, and selects that model for the next turn. | Passed |

## Bugs found and fixed

- The connector waited for a console when the Windows test supplied its code through a pipe. It now uses hidden entry in an interactive terminal and reads redirected input directly. The two-session test passed on retry.
- A disconnected PC could leave a pending chat locked. Unpairing now clears its outstanding jobs and releases the affected conversations. A test checks the conversation can be used again.
- A retry with the same comparison ID could silently accept a different answer. The API now rejects conflicting retries and returns the original conversation for an identical retry.
- The model menu can grow beyond the available height. It now scrolls within the viewport. The mobile checks covered 320- and 360-pixel widths.

## Security checks

- Pairing requires a signed-in Relay user. Codes expire after five minutes and can be redeemed once. The server stores hashes of the code and connector token. The connector holds its token in memory.
- The connector can claim jobs for its paired account only. It cannot use its token to read conversation history. A different account could neither read the job nor submit a result.
- Ollama remained on `127.0.0.1:11434`. The connector uses fixed Relay and Ollama addresses, checks the installed model list, and skips remote models. It does not open an inbound listener.
- Relay encrypts queued prompts and replies with its server key. The server can read the context, and saved conversations use the existing history storage. Unpairing removes queued jobs. Expired jobs are rejected and cleaned up during polling.
- The comparison endpoint checks ownership, model type, length and timing. A failed or conflicting save rolls back the whole turn. A second account could not write to the original conversation.

## Verification

- Backend integration suite with PostgreSQL and Redis — **19 passed**.
- Browser suite — **14 passed**, including Gemma and three local Ollama models.
- TypeScript check, production frontend build, local health check and Git whitespace check — passed.
- `npm audit --omit=dev` and `pip-audit` for the pinned backend requirements — zero known vulnerabilities reported. The Python scan covered direct dependencies. `pip check` reported no broken requirements.
- Real connector checks used `qwen2.5:1.5b`, `qwen2.5-coder:1.5b` and `qwen2.5:0.5b`. Each reply appeared in the other signed-in client’s history. A separate Chrome test ran the connector as a Windows subprocess.

## Local use and limits

Open [local Relay](http://127.0.0.1:3000), select **Pair my PC** in the model picker and run `.\.venv\Scripts\python.exe scripts/relay-pc.py --local` from the project folder. Paste the code into the connector terminal. Select **Done**, then **Ollama on my PC**. Use **Unpair PC** to revoke access.

One PC can be paired per account. Keep the PC awake with Ollama and the connector running. A restarted connector needs a new code after unpairing. The model picker refreshes status when opened. PC answers arrive as a complete reply. Comparisons currently use Browser AI or Ollama on the device running the browser.

The tests used local Relay and simulated a second device with a separate browser session. Access over the public internet and a physical phone remain unverified. The live site needs the updated frontend and API before pairing can work there. This audit covered these features and the listed dependencies.
