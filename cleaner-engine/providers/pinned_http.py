"""HTTP(S) to an address that was already checked, with no second DNS lookup.

A "resolve, check the address is public, then hand the hostname to requests"
sequence resolves twice: once for the check and again inside the socket
connect. A hostile DNS server can answer the first lookup with a public
address and the second with 127.0.0.1 / 169.254.169.254 (DNS rebinding).

``pinned_session`` returns a Session whose only transport connects to the
CHECKED IP literal. The request still carries the original ``Host`` header
and, for https, the original name as TLS SNI and as the name the certificate
is verified against. Nothing in the session resolves the hostname again.
``trust_env`` is off, so HTTP(S)_PROXY and ~/.netrc cannot redirect the
request or attach credentials.
"""
from __future__ import annotations

from urllib.parse import urlsplit, urlunsplit

import requests
from requests.adapters import HTTPAdapter


class PinnedIPAdapter(HTTPAdapter):
    """Transport that dials ``ip`` for every request, keeping Host and SNI."""

    def __init__(self, hostname: str, ip: str, https: bool, **kwargs):
        self._hostname = hostname
        self._ip = ip
        self._https = https
        super().__init__(max_retries=0, **kwargs)

    def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
        if self._https:
            # SNI + certificate name stay the ORIGINAL hostname, not the IP.
            pool_kwargs["server_hostname"] = self._hostname
            pool_kwargs["assert_hostname"] = self._hostname
        super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)

    def send(self, request, **kwargs):
        parts = urlsplit(request.url)
        literal = f"[{self._ip}]" if ":" in self._ip else self._ip
        netloc = literal if parts.port is None else f"{literal}:{parts.port}"
        request.headers["Host"] = parts.netloc
        request.url = urlunsplit((parts.scheme, netloc, parts.path, parts.query, ""))
        return super().send(request, **kwargs)


def pinned_session(url: str, ip: str) -> requests.Session:
    """A one-destination Session: every request goes to ``ip`` as ``url``'s host."""
    parts = urlsplit(url)
    hostname = (parts.hostname or "").rstrip(".")
    session = requests.Session()
    session.trust_env = False
    # Drop the default adapters so nothing can fall back to a resolving transport.
    session.adapters.clear()
    session.mount(
        f"{parts.scheme}://",
        PinnedIPAdapter(hostname, ip, https=parts.scheme == "https"),
    )
    return session
