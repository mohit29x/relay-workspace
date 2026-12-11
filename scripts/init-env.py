import base64
import secrets
from pathlib import Path


def main():
    root = Path(__file__).resolve().parents[1]
    example = (root / ".env.example").read_text(encoding="utf-8")
    secret = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()
    content = example.replace("replace-with-a-long-random-password", secrets.token_hex(24))
    content = content.replace("replace-with-a-fernet-key", secret)
    try:
        with (root / ".env").open("x", encoding="utf-8") as output:
            output.write(content)
    except FileExistsError:
        print(".env already exists.")
    else:
        print("Created .env with a new database password and credential encryption key.")


if __name__ == "__main__":
    main()
