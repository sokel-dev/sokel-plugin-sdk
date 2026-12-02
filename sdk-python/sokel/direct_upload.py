# Copyright 2026 The Sokel Authors
# SPDX-License-Identifier: Apache-2.0

"""Send one scoped upload to object storage without forwarding it through NATS."""

from __future__ import annotations

import http.client
import io
import os
import re
import secrets
import stat
from datetime import datetime, timezone
from time import monotonic
from typing import Any, Dict, Iterable
from urllib.parse import urlsplit


def remaining_size(src: Any) -> int:
    if isinstance(src, io.BytesIO):
        return src.getbuffer().nbytes - src.tell()
    try:
        info = os.fstat(src.fileno())
        return info.st_size - src.tell() if stat.S_ISREG(info.st_mode) else 0
    except (AttributeError, OSError, ValueError):
        return 0


def _grant_deadline(value: Any) -> float:
    if not isinstance(value, str):
        raise ValueError("invalid direct upload grant expiry")
    match = re.fullmatch(
        r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
        r"(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:[0-9]{2})",
        value,
    )
    if match is None:
        raise ValueError("invalid direct upload grant expiry")
    date, fraction, offset = match.groups()
    # Go emits up to nine fractional digits. Python 3.9 accepts six or three in fromisoformat.
    fraction = (fraction or "").ljust(6, "0")[:6]
    offset = "+00:00" if offset == "Z" else offset
    try:
        expires_at = datetime.fromisoformat(f"{date}.{fraction}{offset}")
    except ValueError:
        raise ValueError("invalid direct upload grant expiry") from None
    lifetime = (expires_at - datetime.now(timezone.utc)).total_seconds()
    if lifetime <= 0:
        raise ValueError("expired direct upload grant")
    return monotonic() + lifetime


def send_direct_upload(grant: Dict[str, Any], src: Any, size: int) -> None:
    url = urlsplit(grant["url"])
    method = grant.get("method")
    if (not grant.get("uploadId") or method not in ("PUT", "POST") or url.scheme not in ("http", "https")
            or not url.hostname or url.username is not None):
        raise ValueError("invalid direct upload grant")
    deadline = _grant_deadline(grant.get("expiresAt"))

    def remaining_timeout() -> float:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("direct upload grant expired")
        return min(remaining, 30.0)

    headers = dict(grant.get("headers") or {})
    prefix, suffix = b"", b""
    if method == "POST":
        boundary = secrets.token_hex(24)
        fields = grant.get("fields") or {}
        parts = [
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{fields[key]}\r\n'
            for key in ("key", "token")
        ]
        mime = headers.get("Content-Type", "application/octet-stream")
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload"\r\n'
                     f"Content-Type: {mime}\r\n\r\n")
        prefix = "".join(parts).encode()
        suffix = f"\r\n--{boundary}--\r\n".encode()
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    headers["Content-Length"] = str(size + len(prefix) + len(suffix))

    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    conn = connection(url.hostname, url.port, timeout=remaining_timeout())

    def refresh_timeout() -> None:
        timeout = remaining_timeout()
        if conn.sock is not None:
            conn.sock.settimeout(timeout)

    def body() -> Iterable[bytes]:
        if prefix:
            refresh_timeout()
            yield prefix
        left = size
        while left:
            chunk = src.read(min(left, 1 << 20))
            if not chunk:
                raise OSError("file ended before its declared size")
            left -= len(chunk)
            refresh_timeout()
            yield chunk
        if suffix:
            refresh_timeout()
            yield suffix

    target = url.path or "/"
    if url.query:
        target += "?" + url.query
    try:
        conn.request(method, target, body=body(), headers=headers)
        refresh_timeout()
        response = conn.getresponse()
        remaining_timeout()
        if not 200 <= response.status < 300:
            raise RuntimeError(f"direct upload rejected by storage: HTTP {response.status}")
    finally:
        conn.close()
