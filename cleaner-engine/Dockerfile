FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016

WORKDIR /app

COPY pyproject.toml constraints.txt /app/
COPY app.py /app/
COPY config.py /app/
COPY ai /app/ai
COPY providers /app/providers
COPY cleanup /app/cleanup
COPY backup /app/backup

# EO-ENGINE-LOCK-1: install WITH the lock (pip -c) so rebuilding the same sha
# yields the same versions as the dogfood engine image.
RUN pip install --no-cache-dir -c constraints.txt .

EXPOSE 8000

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
