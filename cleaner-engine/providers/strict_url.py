"""Parse a caller- or sender-chosen URL only when every parser agrees on it.

urllib.parse and urllib3 (what requests actually connects with) disagree on
some inputs: urllib3 treats "\\" as an authority delimiter, so
``http://127.0.0.1\\@public.example/`` is checked by urlparse as
``public.example`` but sent to 127.0.0.1. Any such ambiguity is refused.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional
from urllib.parse import urlparse

from urllib3.util import parse_url


class UnsafeURL(ValueError):
    """The URL is malformed or parsers disagree on where it points."""


@dataclass(frozen=True)
class StrictURL:
    scheme: str
    host: str  # lowercase, no brackets around an IPv6 literal
    port: Optional[int]
    path: str  # raw (still percent-encoded)
    query: str


def _bare(host: Optional[str]) -> str:
    host = (host or '').lower()
    if host.startswith('[') and host.endswith(']'):
        host = host[1:-1]
    return host


def strict_parse(url: str) -> StrictURL:
    """Return the parsed URL, or raise UnsafeURL.

    Refuses backslashes, whitespace, control characters, non-ASCII, any
    userinfo ("@" in the authority), and any disagreement between
    urllib.parse and urllib3 on scheme, host or port.
    """
    if not isinstance(url, str) or not url:
        raise UnsafeURL('empty URL')
    if '\\' in url:
        raise UnsafeURL('URL contains a backslash')
    if any(c.isspace() or ord(c) < 0x20 or ord(c) == 0x7F or ord(c) > 0x7E for c in url):
        raise UnsafeURL('URL contains whitespace, control or non-ASCII characters')
    try:
        ours = urlparse(url)
        our_port = ours.port
        theirs = parse_url(url)
    except ValueError as exc:  # urllib3 LocationParseError is a ValueError
        raise UnsafeURL('URL is not valid') from exc
    if '@' in ours.netloc or theirs.auth is not None:
        raise UnsafeURL('URL carries userinfo')
    scheme = (ours.scheme or '').lower()
    host = _bare(ours.hostname)
    if (
        not scheme
        or not host
        or scheme != (theirs.scheme or '').lower()
        or host != _bare(theirs.host)
        or our_port != theirs.port
    ):
        raise UnsafeURL('URL parsers disagree on its destination')
    return StrictURL(scheme=scheme, host=host, port=our_port, path=ours.path, query=ours.query)
