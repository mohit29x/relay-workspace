import io
import sys
import zipfile

from docx import Document
from pypdf import PdfReader

MAX_EXTRACTED = 300_000
MAX_DOCX_BYTES = 30 * 1024 * 1024


class DocumentError(ValueError):
    pass


def _verify_docx_archive(data: bytes) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if (len(entries) > 500 or sum(item.file_size for item in entries) > MAX_DOCX_BYTES
                or any(item.flag_bits & 1 for item in entries)):
            raise DocumentError("The DOCX archive is too large or encrypted.")
        if "word/document.xml" not in archive.namelist():
            raise DocumentError("The upload is not a valid DOCX file.")
        # Stream-decompress each entry to defeat spoofed ZIP central-directory sizes.
        total = 0
        for item in entries:
            with archive.open(item) as member:
                while chunk := member.read(65536):
                    total += len(chunk)
                    if total > MAX_DOCX_BYTES:
                        raise DocumentError("The DOCX archive is too large or encrypted.")


def extract_text(data, extension):
    parts = []
    if extension == ".pdf":
        if not data.startswith(b"%PDF-"):
            raise DocumentError("The upload is not a valid PDF.")
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted or len(reader.pages) > 200:
            raise DocumentError("Use an unencrypted PDF with at most 200 pages.")
        total = 0
        for page in reader.pages:
            text = page.extract_text() or ""
            total += len(text)
            if total > MAX_EXTRACTED:
                raise DocumentError("The extracted document exceeds 300,000 characters.")
            parts.append(text)
    elif extension == ".docx":
        _verify_docx_archive(data)
        document = Document(io.BytesIO(data))
        parts.extend(paragraph.text for paragraph in document.paragraphs)
        parts.extend(" | ".join(cell.text for cell in row.cells)
                     for table in document.tables for row in table.rows)
    else:
        try:
            parts = [data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")]
        except UnicodeDecodeError as exc:
            raise DocumentError("Save text files as UTF-8 or UTF-16 before uploading.") from exc
    text = "\n".join(parts).replace("\r\n", "\n").strip()
    if not text or "\0" in text:
        raise DocumentError("The file has no readable text. Scanned PDFs require OCR before upload.")
    if len(text) > MAX_EXTRACTED:
        raise DocumentError("The extracted document exceeds 300,000 characters.")
    return text


def main(extension):
    if sys.platform != "win32":
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
        resource.setrlimit(resource.RLIMIT_CPU, (12, 13))
    try:
        content = extract_text(sys.stdin.buffer.read(10 * 1024 * 1024 + 1), extension)
    except DocumentError as exc:
        sys.stdout.buffer.write(str(exc).encode("utf-8"))
        return 2
    except Exception:
        return 1
    sys.stdout.buffer.write(content.encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
