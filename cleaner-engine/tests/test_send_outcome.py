"""EO-LOSTREPLY-ENGINE-1: a LOST provider reply must be UNKNOWN_OUTCOME, not
send_failed.

A timeout, a socket reset, or a 5xx from /mail/send means the request may have
already reached Gmail/Graph and been delivered; reporting it send_failed invites
the scheduler to re-send the same mail (double send). Only a PROVABLE not-sent
(a 4xx, a pre-request build/credential failure, a connection refused / DNS) may
stay send_failed. Fail safe: anything unclassifiable is UNKNOWN_OUTCOME.

These tests drive the real /mail/send route with a fake provider whose
send_message raises each failure kind, and unit-test the shared classifier.
Fixtures use fictional hosts (example.com) only.
"""
from __future__ import annotations

import http.client
import logging
import socket
import ssl
from typing import Any

import googleapiclient.errors
import pytest
import requests
from fastapi.testclient import TestClient

import app
from providers.send_outcome import (
    SEND_FAILED,
    UNKNOWN_OUTCOME,
    SendNotSentError,
    classify_send_exception,
    is_lost_reply_status,
)


def _gapi_http_error(status_code: int) -> googleapiclient.errors.HttpError:
    """A googleapiclient HttpError carrying a given provider status (4xx/5xx)."""

    class _Resp:
        def __init__(self, status: int):
            self.status = status
            self.reason = "provider response"

    return googleapiclient.errors.HttpError(_Resp(status_code), b"provider body")


def _requests_http_error(status_code: int) -> requests.HTTPError:
    class _Response:
        def __init__(self, code: int):
            self.status_code = code

    return requests.HTTPError(f"HTTP {status_code}", response=_Response(status_code))


def _with_cause(exc: BaseException, cause: BaseException) -> BaseException:
    exc.__cause__ = cause
    return exc


class RaisingSendProvider:
    """A provider whose send_message raises a fixed exception and counts calls.

    It records how many times the engine calls it so the tests can prove the
    engine does NOT re-send internally (retries belong to the scheduler).
    """

    def __init__(self, exc: BaseException, provider_type: str = "gmail"):
        self._exc = exc
        self.provider_type = provider_type
        self.send_calls = 0

    def authenticate(self, credentials: dict[str, Any]) -> bool:
        return True

    def send_message(self, **kwargs: Any) -> None:
        self.send_calls += 1
        raise self._exc


def _client_with_raising_provider(monkeypatch, exc: BaseException, tmp_path):
    monkeypatch.setenv("ENGINE_SHARED_SECRET", "test-secret")
    monkeypatch.setenv("BACKUP_ROOT", str(tmp_path))
    provider = RaisingSendProvider(exc)
    monkeypatch.setattr(
        app.provider_factory, "create_provider", lambda *args, **kwargs: provider
    )
    return TestClient(app.app), provider


def _post_send(client: TestClient, to: str = "victim-42@example.com") -> dict[str, Any]:
    response = client.post(
        "/mail/send",
        headers={"X-Engine-Token": "test-secret"},
        json={
            "provider": "gmail",
            "credentials": {"token": "abc"},
            "from": "me@example.com",
            "to": to,
            "subject": "Hi",
            "body": "Hello there",
        },
    )
    assert response.status_code == 200
    return response.json()


# ---------------------------------------------------------------------------
# App-level: the fake provider raises each failure kind; the /mail/send route
# must answer with the right reason and call send_message exactly once.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "exc",
    [
        pytest.param(requests.Timeout("read timed out"), id="a-requests-timeout"),
        pytest.param(ConnectionResetError("connection reset by peer"), id="b-connection-reset"),
        pytest.param(_gapi_http_error(503), id="c-gapi-http-503"),
        pytest.param(RuntimeError("unknown provider failure"), id="d-unknown-runtime"),
    ],
)
def test_lost_reply_is_unknown_outcome_and_not_retried(monkeypatch, tmp_path, exc):
    client, provider = _client_with_raising_provider(monkeypatch, exc, tmp_path)
    body = _post_send(client)
    assert body["accepted"] is False
    assert body["provider_message_id"] is None
    assert body["reason"] == UNKNOWN_OUTCOME
    assert provider.send_calls == 1


@pytest.mark.parametrize(
    "exc",
    [
        pytest.param(_gapi_http_error(400), id="e-gapi-http-400"),
        pytest.param(
            SendNotSentError("credential refresh failed before send"),
            id="f-credential-before-send",
        ),
    ],
)
def test_not_sent_is_send_failed(monkeypatch, tmp_path, exc):
    client, provider = _client_with_raising_provider(monkeypatch, exc, tmp_path)
    body = _post_send(client)
    assert body["accepted"] is False
    assert body["reason"] == SEND_FAILED
    assert provider.send_calls == 1


def test_send_log_never_leaks_recipient_address(monkeypatch, tmp_path, caplog):
    """(g) str(exc) carries the recipient; the route must log the CLASS only."""
    recipient = "victim-42@example.com"
    exc = RuntimeError(f"failed to deliver mail to {recipient}")
    client, _ = _client_with_raising_provider(monkeypatch, exc, tmp_path)
    with caplog.at_level(logging.WARNING, logger="app"):
        body = _post_send(client, to=recipient)
    assert body["reason"] == UNKNOWN_OUTCOME
    assert recipient not in caplog.text
    assert "outcome unknown, not retried" in caplog.text


# ---------------------------------------------------------------------------
# Unit: the shared classifier itself.
# ---------------------------------------------------------------------------


def test_classify_not_sent_is_send_failed():
    assert classify_send_exception(SendNotSentError("build failed")) == SEND_FAILED
    assert classify_send_exception(_gapi_http_error(400)) == SEND_FAILED
    assert classify_send_exception(_gapi_http_error(403)) == SEND_FAILED
    assert classify_send_exception(_requests_http_error(400)) == SEND_FAILED
    assert classify_send_exception(ConnectionRefusedError("refused")) == SEND_FAILED
    assert classify_send_exception(socket.gaierror(socket.EAI_NONAME, "no host")) == SEND_FAILED
    # A requests connection error that wraps a refused / DNS failure.
    refused = _with_cause(
        requests.ConnectionError("wrapped"), ConnectionRefusedError("refused")
    )
    assert classify_send_exception(refused) == SEND_FAILED
    dns = _with_cause(requests.ConnectionError("wrapped"), socket.gaierror(0, "no host"))
    assert classify_send_exception(dns) == SEND_FAILED


def test_classify_lost_reply_is_unknown_outcome():
    assert classify_send_exception(requests.Timeout("timeout")) == UNKNOWN_OUTCOME
    assert classify_send_exception(TimeoutError("timeout")) == UNKNOWN_OUTCOME
    assert classify_send_exception(ConnectionResetError("reset")) == UNKNOWN_OUTCOME
    assert classify_send_exception(ConnectionAbortedError("aborted")) == UNKNOWN_OUTCOME
    assert classify_send_exception(http.client.RemoteDisconnected()) == UNKNOWN_OUTCOME
    assert classify_send_exception(ssl.SSLError("bad record mac")) == UNKNOWN_OUTCOME
    assert classify_send_exception(_gapi_http_error(500)) == UNKNOWN_OUTCOME
    assert classify_send_exception(_gapi_http_error(503)) == UNKNOWN_OUTCOME
    assert classify_send_exception(_requests_http_error(503)) == UNKNOWN_OUTCOME
    # A requests connection error that wraps a reset (after connect).
    reset = _with_cause(requests.ConnectionError("wrapped"), ConnectionResetError("reset"))
    assert classify_send_exception(reset) == UNKNOWN_OUTCOME
    # A requests connection error with no recognizable refused/DNS cause.
    assert classify_send_exception(requests.ConnectionError("conn error")) == UNKNOWN_OUTCOME


def test_classify_unknown_kind_is_fail_safe_unknown():
    # The default for an unclassifiable exception is UNKNOWN_OUTCOME: never
    # re-send on doubt.
    assert classify_send_exception(RuntimeError("unknown")) == UNKNOWN_OUTCOME
    assert classify_send_exception(ValueError("boom")) == UNKNOWN_OUTCOME
    assert classify_send_exception(KeyError("missing")) == UNKNOWN_OUTCOME
    assert classify_send_exception(ZeroDivisionError()) == UNKNOWN_OUTCOME


def test_is_lost_reply_status_only_5xx():
    assert is_lost_reply_status(500) is True
    assert is_lost_reply_status(502) is True
    assert is_lost_reply_status(503) is True
    assert is_lost_reply_status(599) is True
    assert is_lost_reply_status(400) is False
    assert is_lost_reply_status(404) is False
    assert is_lost_reply_status(499) is False
    assert is_lost_reply_status(200) is False
    assert is_lost_reply_status(202) is False
    assert is_lost_reply_status(301) is False
    assert is_lost_reply_status(None) is False
