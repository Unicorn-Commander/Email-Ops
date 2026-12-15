"""Send-outcome classification for the /mail/send lane (EO-LOSTREPLY-ENGINE-1).

A send whose provider reply is LOST (a timeout, a socket reset, a 5xx) may
already have been delivered: the request left the process before the failure.
Reporting it as ``send_failed`` invites the scheduler to re-send it, so the
recipient gets the same mail two or three times. Such a send must be reported
as ``UNKNOWN_OUTCOME`` (never auto-retried by the scheduler).

Only a PROVABLE not-sent may be ``send_failed``: a 4xx the provider answers
before sending, a failure raised before the provider HTTP request (credential /
refresh, message build / validation, attachment), or a connection refused / DNS
failure where nothing left the host. Fail safe: anything that cannot be
classified is ``UNKNOWN_OUTCOME`` (never re-send on doubt).

The classifier inspects exception TYPES and carried HTTP statuses only. It never
reads ``str(exc)``: a provider error message can carry a recipient address, and
the /mail/send route logs by exception CLASS for exactly this reason.
"""
from __future__ import annotations

import http.client
import socket
import ssl
from typing import Iterator, Optional

import requests

# The two send-outcome reasons the backend honours. ``UNKNOWN_OUTCOME`` is the
# exact string backend/src/email/email.service.ts maps to a non-retried,
# human-confirmable outcome; every other reason is a retryable FAILED.
SEND_FAILED = "send_failed"
UNKNOWN_OUTCOME = "UNKNOWN_OUTCOME"


class SendNotSentError(Exception):
    """A provider failure that PROVABLY happened before the provider HTTP
    request left the process (credential/refresh, message build/validation,
    attachment). Safe to report the send as ``send_failed`` because the request
    demonstrably never reached the provider. Raised with a reason that carries
    no address (inspect ``__cause__`` for the original) so logging the class is
    always safe.
    """


def _exc_chain(exc: BaseException) -> Iterator[BaseException]:
    """Yield ``exc`` then each chained cause/context, de-duplicated by id."""
    seen: set[int] = set()
    current: Optional[BaseException] = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


def _chain_has(exc: BaseException, types: tuple[type, ...]) -> bool:
    return any(isinstance(link, types) for link in _exc_chain(exc))


def _http_status_of(exc: BaseException) -> Optional[int]:
    """The HTTP status a provider error carries, or None when it has none.

    ``googleapiclient.errors.HttpError`` exposes ``.resp.status``; a
    ``requests.HTTPError`` exposes ``.response.status_code`` (it is the only
    requests exception with a non-None ``.response`` -- timeouts and connection
    errors carry ``.response is None`` and so return None here).
    """
    resp = getattr(exc, "resp", None)
    status = getattr(resp, "status", None)
    if isinstance(status, int):
        return status
    response = getattr(exc, "response", None)
    if response is not None:
        status = getattr(response, "status_code", None)
        if isinstance(status, int):
            return status
    return None


def classify_send_exception(exc: BaseException) -> str:
    """Map a ``send_message`` exception to a send-outcome reason.

    Returns ``SEND_FAILED`` only when the mail PROVABLY did not leave the host
    (a before-send failure, a 4xx refusal, or a connection refused / DNS
    failure). Everything else -- a timeout, a reset/abort after connect, a 5xx,
    or any unclassifiable exception -- returns ``UNKNOWN_OUTCOME`` (fail safe:
    never re-send on doubt).
    """
    # Provably before the request left (credential/refresh, build, attachment).
    if isinstance(exc, SendNotSentError):
        return SEND_FAILED

    # A provider HTTP error carrying a status: a 4xx was refused before send;
    # a 5xx (or any other answer) means the request reached the provider.
    status = _http_status_of(exc)
    if status is not None:
        return SEND_FAILED if 400 <= status < 500 else UNKNOWN_OUTCOME

    # A timeout: the request may have been sent before it timed out. (socket
    # .timeout is TimeoutError itself on py>=3.10, so this covers both.)
    if isinstance(exc, (TimeoutError, requests.Timeout)):
        return UNKNOWN_OUTCOME

    # Connection refused / DNS failure: nothing left the host, safe to retry.
    if _chain_has(exc, (ConnectionRefusedError, socket.gaierror)):
        return SEND_FAILED

    # A reset/abort after connect, or an ssl error mid-stream: the request may
    # have reached the provider (http.client.RemoteDisconnected is a
    # ConnectionResetError, so it is covered here).
    if _chain_has(exc, (ConnectionResetError, ConnectionAbortedError, ssl.SSLError)):
        return UNKNOWN_OUTCOME

    # A requests connection error that is not a refused/DNS failure above.
    if isinstance(exc, requests.exceptions.ConnectionError):
        return UNKNOWN_OUTCOME

    # Fail safe: never re-send on doubt.
    return UNKNOWN_OUTCOME


def is_lost_reply_status(status_code: object) -> bool:
    """True when a provider HTTP status means the reply was LOST (a 5xx): the
    request reached the provider and may have been processed, so the outcome is
    unknown, not a retryable failure. A 4xx (and other non-5xx) stays a failure
    reason -- the provider refused before sending.
    """
    return isinstance(status_code, int) and 500 <= status_code < 600
