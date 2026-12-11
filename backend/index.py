import os

from app.main import create_app

if os.getenv("VERCEL") == "1":
    os.environ.setdefault("HF_HOME", "/tmp/relay-huggingface")
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

app = create_app()
