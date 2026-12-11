FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt \
    && useradd --system --create-home relay \
    && mkdir -p /cache/embeddings \
    && chown -R relay:relay /cache

COPY app ./app
USER relay
EXPOSE 8000
CMD ["python", "-m", "app.serve"]
