"""Per-sender unsubscribe branches: one-click / mailto / link_returned / unavailable / failed."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from cleanup.unsubscribe import (
    STATUS_FAILED,
    STATUS_LINK_RETURNED,
    STATUS_UNAVAILABLE,
    STATUS_UNSUBSCRIBED,
    has_one_click_post,
    parse_list_unsubscribe,
    unsubscribe_sender,
    unsubscribe_senders,
)
from providers.mail_client import SendResult

_PUBLIC_IP = "93.184.215.14"  # a public address; never contacted (requests.post is mocked)


@pytest.fixture(autouse=True)
def _no_dns(monkeypatch):
    """No network in tests: every hostname "resolves" to a public IP unless a
    test overrides cleanup.unsubscribe._resolve_host itself."""
    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", lambda host: [_PUBLIC_IP])


class _Msg:
    def __init__(self, mid, sender, headers):
        self.id = mid
        self.sender = sender
        self.headers = headers
        self.subject = "promo"
        self.labels = []


class _StubProvider:
    def __init__(self, message: _Msg | None, send_ok: bool = True):
        self._message = message
        self.send_ok = send_ok
        self.sent = []

    def list_messages(self, query="", max_results=100, page_token=None, folder=None):
        if self._message is None:
            return [], None
        return [SimpleNamespace(id=self._message.id)], None

    def get_message(self, message_id, format="metadata"):
        assert self._message is not None
        return self._message

    def send_message(self, from_addr, to_addr, subject, body, in_reply_to_thread_id=None, **kwargs):
        self.sent.append((to_addr, subject, body))
        return SendResult(accepted=self.send_ok, provider_message_id="s1", thread_id=None)


def test_parse_list_unsubscribe_angle_brackets():
    uris = parse_list_unsubscribe(
        "<https://ex.example/u>, <mailto:unsub@ex.example?subject=bye>"
    )
    assert uris == [
        "https://ex.example/u",
        "mailto:unsub@ex.example?subject=bye",
    ]


def test_has_one_click_post():
    assert has_one_click_post("List-Unsubscribe=One-Click") is True
    assert has_one_click_post("list-unsubscribe=one-click") is True
    assert has_one_click_post(None) is False
    assert has_one_click_post("something-else") is False


def test_one_click_unsubscribed():
    msg = _Msg(
        "m1",
        "Promo <promo@shop.com>",
        {
            "List-Unsubscribe": "<https://shop.example/unsub>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
    )
    provider = _StubProvider(msg)
    with patch("cleanup.unsubscribe.requests.post") as post:
        post.return_value = SimpleNamespace(status_code=200)
        result = unsubscribe_sender(provider, "promo@shop.com")
    assert result.status == STATUS_UNSUBSCRIBED
    assert result.method == "one_click"
    assert result.url == "https://shop.example/unsub"
    post.assert_called_once()
    # Must be a POST with the RFC 8058 body — never a GET.
    assert post.call_args.kwargs.get("data") == {"List-Unsubscribe": "One-Click"}


def test_one_click_never_follows_redirects():
    """SECURITY INVARIANT: allow_redirects must be False.

    requests downgrades POST -> GET on a 301/302/303, so following a redirect
    would silently perform the arbitrary GET fetch this module promises never
    to do (tracker confirmation, and SSRF to an attacker-chosen Location).
    A 3xx still counts as accepted — we just decline to follow it.
    """
    msg = _Msg(
        "m1",
        "Promo <promo@shop.com>",
        {
            "List-Unsubscribe": "<https://shop.example/unsub>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
    )
    provider = _StubProvider(msg)
    with patch("cleanup.unsubscribe.requests.post") as post:
        post.return_value = SimpleNamespace(status_code=302)
        result = unsubscribe_sender(provider, "promo@shop.com")
    assert post.call_args.kwargs.get("allow_redirects") is False
    # A redirect response is still a successful one-click, un-followed.
    assert result.status == STATUS_UNSUBSCRIBED


def test_one_click_failed_http():
    msg = _Msg(
        "m1",
        "Promo <promo@shop.com>",
        {
            "List-Unsubscribe": "<https://shop.example/unsub>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
    )
    provider = _StubProvider(msg)
    with patch("cleanup.unsubscribe.requests.post") as post:
        post.return_value = SimpleNamespace(status_code=500)
        result = unsubscribe_sender(provider, "promo@shop.com")
    assert result.status == STATUS_FAILED
    assert result.method == "one_click"


def test_mailto_unsubscribed():
    msg = _Msg(
        "m1",
        "News <news@list.com>",
        {"List-Unsubscribe": "<mailto:leave@list.com?subject=unsubscribe>"},
    )
    provider = _StubProvider(msg)
    result = unsubscribe_sender(provider, "news@list.com")
    assert result.status == STATUS_UNSUBSCRIBED
    assert result.method == "mailto"
    assert provider.sent == [("leave@list.com", "unsubscribe", "Please unsubscribe me.")]


def test_link_returned_never_fetches_get():
    msg = _Msg(
        "m1",
        "Shop <shop@x.com>",
        {"List-Unsubscribe": "<https://x.com/unsub?token=abc>"},
    )
    provider = _StubProvider(msg)
    with patch("cleanup.unsubscribe.requests.get") as get:
        with patch("cleanup.unsubscribe.requests.post") as post:
            result = unsubscribe_sender(provider, "shop@x.com")
    assert result.status == STATUS_LINK_RETURNED
    assert result.method == "link"
    assert result.url == "https://x.com/unsub?token=abc"
    get.assert_not_called()
    post.assert_not_called()


def test_unavailable_no_headers():
    msg = _Msg("m1", "Friend <friend@example.com>", {})
    provider = _StubProvider(msg)
    result = unsubscribe_sender(provider, "friend@example.com")
    assert result.status == STATUS_UNAVAILABLE
    assert result.method == "filter"
    assert "no unsubscribe" in (result.detail or "").lower() or "filter" in (result.detail or "").lower()


def test_unavailable_no_message():
    provider = _StubProvider(None)
    result = unsubscribe_sender(provider, "missing@example.com")
    assert result.status == STATUS_UNAVAILABLE


def test_batch_per_sender_never_blanket():
    # First sender one-click, second no message → mixed outcomes in one batch.
    msg = _Msg(
        "m1",
        "A <a@x.com>",
        {
            "List-Unsubscribe": "<https://a.example/u>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
    )

    class Mixed(_StubProvider):
        def list_messages(self, query="", max_results=100, page_token=None, folder=None):
            if "a@x.com" in query:
                return [SimpleNamespace(id="m1")], None
            return [], None

        def get_message(self, message_id, format="metadata"):
            return msg

    with patch("cleanup.unsubscribe.requests.post") as post:
        post.return_value = SimpleNamespace(status_code=200)
        batch = unsubscribe_senders(Mixed(msg), ["a@x.com", "b@y.com"])
    assert [r.status for r in batch.results] == [STATUS_UNSUBSCRIBED, STATUS_UNAVAILABLE]
    d = batch.to_dict()
    assert "results" in d and len(d["results"]) == 2


# ---------------------------------------------------------------------------
# E2: the one-click POST target is sender-chosen, so it must be public
# (sweep 529287be). Blocked targets make NO request.
# ---------------------------------------------------------------------------

def _one_click_msg(url):
    return _Msg(
        "m1",
        "Promo <promo@shop.com>",
        {"List-Unsubscribe": f"<{url}>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"},
    )


@pytest.mark.parametrize(
    "resolved",
    [
        "127.0.0.1",        # loopback
        "10.1.2.3",         # RFC 1918
        "172.16.0.5",       # RFC 1918
        "192.168.1.1",      # RFC 1918
        "169.254.169.254",  # link-local / cloud metadata
        "100.64.0.1",       # CGNAT 100.64.0.0/10
        "192.0.0.10",       # 192.0.0.0/24 (is_global True on py3.12+)
        "0.0.0.0",
        "224.0.0.1",        # multicast
        "::1",              # IPv6 loopback
        "fd00::1",          # IPv6 ULA
        "fe80::1",          # IPv6 link-local
        "::ffff:127.0.0.1",  # v4-mapped loopback
        "64:ff9b::a9fe:a9fe",  # NAT64 of 169.254.169.254
    ],
)
def test_one_click_refuses_non_public_resolution(monkeypatch, resolved):
    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", lambda host: [resolved])
    provider = _StubProvider(_one_click_msg("https://unsub.example/u"))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED
    assert result.detail == "one-click URL host is not public"


def test_one_click_refuses_when_any_resolved_address_is_private(monkeypatch):
    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", lambda host: [_PUBLIC_IP, "10.0.0.1"])
    provider = _StubProvider(_one_click_msg("https://unsub.example/u"))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED


@pytest.mark.parametrize(
    "url",
    [
        "http://169.254.169.254/latest/meta-data/",
        "https://127.0.0.1/u",
        "https://[::1]/u",
        "https://[fe80::1%25eth0]/u",
        "http://localhost/u",
        "http://app.localhost/u",
    ],
)
def test_one_click_refuses_literal_and_localhost_hosts_without_dns(monkeypatch, url):
    def boom(host):
        raise AssertionError(f"must not resolve {host}")

    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", boom)
    provider = _StubProvider(_one_click_msg(url))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED


def test_one_click_unresolvable_host_fails_without_post(monkeypatch):
    def nxdomain(host):
        raise OSError("Name or service not known")

    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", nxdomain)
    provider = _StubProvider(_one_click_msg("https://nope.example/u"))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED
    assert "did not resolve" in result.detail


@pytest.mark.parametrize("url", ["https://unsub.example/u?id=1", "http://unsub.example/u"])
def test_one_click_public_host_posts_with_timeout_no_redirects(url):
    provider = _StubProvider(_one_click_msg(url))
    with patch("cleanup.unsubscribe.requests.post") as post:
        post.return_value = SimpleNamespace(status_code=200)
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_called_once()
    assert post.call_args.args[0] == url
    assert post.call_args.kwargs["allow_redirects"] is False
    assert post.call_args.kwargs["timeout"] == 15.0
    assert result.status == STATUS_UNSUBSCRIBED


def test_is_public_address_accepts_public_v4_and_v6():
    from cleanup.unsubscribe import is_public_address

    assert is_public_address("93.184.215.14") is True
    assert is_public_address("2606:4700::1111") is True
    assert is_public_address("not-an-ip") is False


# ---------------------------------------------------------------------------
# R1 (review of #161): URLs urllib3 would read differently from urlparse, or
# that carry userinfo / whitespace / control characters, are refused.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1\\@public.example/",  # urllib3 connects to 127.0.0.1
        "https://unsub.example\\@evil.example/u",
        "https://user@unsub.example/u",
        "https://user:pw@unsub.example/u",
        "https://@unsub.example/u",
        "https://unsub.\texample/u",
        "https://unsub.example\t/u",
        "https://unsub.example/u\x00",
        "https://unsub.example /u",
    ],
)
def test_one_click_refuses_ambiguous_urls_without_request(monkeypatch, url):
    def boom(host):
        raise AssertionError(f"must not resolve {host}")

    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", boom)
    provider = _StubProvider(_one_click_msg(url))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED
    assert result.detail == "one-click URL is invalid"


# R4 (review of #161): deprecated / tunnelled IPv6 forms of private space.
@pytest.mark.parametrize(
    "ip",
    [
        "fec0::1",            # site-local fec0::/10 (is_global is True)
        "feff:ffff::1",       # top of fec0::/10
        "::7f00:1",           # IPv4-compatible 127.0.0.1
        "::a9fe:a9fe",        # IPv4-compatible 169.254.169.254
        "::5db8:d70e",        # IPv4-compatible of a public v4: ::/96 refused whole
        "2002:7f00:1::1",     # 6to4 of 127.0.0.1
        "2002:a00:1::1",      # 6to4 of 10.0.0.1
        "2002:a9fe:a9fe::1",  # 6to4 of 169.254.169.254
        "2002:c0a8:101::1",   # 6to4 of 192.168.1.1
    ],
)
def test_is_public_address_refuses_deprecated_and_tunnelled_v6(ip):
    from cleanup.unsubscribe import is_public_address

    assert is_public_address(ip) is False


def test_one_click_refuses_site_local_resolution(monkeypatch):
    monkeypatch.setattr("cleanup.unsubscribe._resolve_host", lambda host: ["fec0::1"])
    provider = _StubProvider(_one_click_msg("https://unsub.example/u"))
    with patch("cleanup.unsubscribe.requests.post") as post:
        result = unsubscribe_sender(provider, "promo@shop.com")
    post.assert_not_called()
    assert result.status == STATUS_FAILED
