"""Connect a running local Ollama to Relay without opening an inbound port."""
import argparse
import asyncio
import json
import re
import sys
from getpass import getpass

import httpx

LIVE = "https://relay-workspace-psi.vercel.app/api/pc"
LOCAL = "http://127.0.0.1:3000/api/pc"
OLLAMA = "http://127.0.0.1:11434"


async def discover(local):
    response = await local.get("/api/tags")
    response.raise_for_status()
    return [model["name"] for model in response.json()["models"]
            if not model.get("remote_model") and not model.get("remote_host")
            and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,149}", model["name"])
            and not model["name"].lower().endswith(("-cloud", ":cloud"))]


async def generate(local, job, models):
    if job["model"] not in models or job["limit"] not in (128, 512, 1024):
        return {}
    content = ""
    async with local.stream("POST", "/api/chat", json={
        "model": job["model"], "messages": job["messages"], "stream": True,
        "options": {"num_ctx": 4096, "num_predict": job["limit"]},
    }) as response:
        response.raise_for_status()
        async for line in response.aiter_lines():
            if not line:
                continue
            event = json.loads(line)
            if event.get("error"):
                return {}
            content += event.get("message", {}).get("content", "")
            if len(content) > 40000:
                return {}
            if event.get("done"):
                return {
                    "content": content.replace("\0", ""),
                    "load_ms": min(180000, round(event.get("load_duration", 0) / 1_000_000)),
                    "limited": event.get("done_reason") == "length" or event.get("eval_count") == job["limit"],
                }
    return {}


async def process(relay, local, models, task):
    # Heartbeats keep the PC online and allow Stop or Unpair to cancel a long answer.
    work = asyncio.create_task(generate(local, task["job"], models))
    try:
        while not work.done():
            done, _ = await asyncio.wait({work}, timeout=5)
            if not done:
                check = await relay.post("/poll", params={"active": task["id"]})
                check.raise_for_status()
                if not check.json()["active"]:
                    return
        try:
            result = work.result()
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            result = {}
        response = await relay.post("/result/" + task["id"], json=result)
        if response.status_code != 404:
            response.raise_for_status()
    finally:
        work.cancel()
        await asyncio.gather(work, return_exceptions=True)


async def serve(relay, local, code):
    models = await discover(local)
    if not models:
        raise SystemExit("No installed local models found. Start Ollama and install a model first.")
    response = await relay.post("/connect", json={"models": models}, headers={"Authorization": "Bearer " + code})
    if response.status_code == 401:
        raise SystemExit("The code expired or was used. Request a new code in Relay.")
    response.raise_for_status()
    relay.headers["Authorization"] = "Bearer " + response.json()["token"]
    print("PC paired. Keep this window open. In Relay, choose Ollama on my PC.", flush=True)
    idle = 0
    while True:
        try:
            response = await relay.post("/poll")
            if response.status_code == 401:
                print("PC disconnected or expired.")
                return
            response.raise_for_status()
            task = response.json()
            if task:
                idle = 0
                await process(relay, local, models, task)
            else:
                idle += 1
                await asyncio.sleep(2 if idle < 15 else 8)
        except httpx.HTTPError:
            print("Connection interrupted. Retrying in five seconds.", flush=True)
            await asyncio.sleep(5)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--local", action="store_true", help="Use the local Relay installation for testing.")
    args = parser.parse_args()
    endpoint = LOCAL if args.local else LIVE
    print("Pairing with", endpoint)
    code = (getpass("Paste the one-time code from Relay: ") if sys.stdin.isatty() else sys.stdin.readline()).strip()
    if not re.fullmatch(r"[a-zA-Z0-9_-]{43}", code):
        raise SystemExit("Enter a valid one-time pairing code from Relay.")
    async with (httpx.AsyncClient(base_url=endpoint, headers={"X-Workspace-Request": "1"}, timeout=20) as relay,
                httpx.AsyncClient(base_url=OLLAMA, trust_env=False, timeout=150) as local):
        await serve(relay, local, code)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("Connector stopped. Unpair the PC in Relay to revoke the connection.")
    except httpx.HTTPError:
        raise SystemExit("Check that Relay and Ollama are reachable.") from None
