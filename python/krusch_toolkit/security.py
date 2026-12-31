"""
Security & Webhook Lego Bricks — constant-time comparison, HMAC-SHA256 webhook verification,
length-hiding SHA-256 Bearer verification, and DNS-rebinding-aware SSRF URL/IP validation.

Imports cleanly in bare Python 3.11+ using stdlib only and emits INV-LEGO-01 envelopes without throwing.
"""

from __future__ import annotations

import base64
import contextlib
import contextvars
import hashlib
import hmac
import ipaddress
import json
import math
import re
import socket
import time
import zlib
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from types import MappingProxyType
from typing import Any
from urllib.parse import quote, quote_plus, urlsplit

from krusch_toolkit.fastapi_app import error_envelope, ok_envelope

__all__ = [
    "constant_time_equal",
    "verify_webhook_hmac",
    "verify_bearer_token",
    "is_private_or_reserved_ip",
    "validate_outbound_url",
    "DEFAULT_NON_SECRET_ENV_KEYS",
    "extract_secret_env",
    "create_secret_value_masker",
    "MaskedExecutionError",
    "PORTAL_ONLY_ACTIONS",
    "MODEL_ATTRIBUTION_PURPOSES",
    "derive_signing_key_id",
    "narrow_capability_authority",
    "mint_capability_token",
    "verify_capability_token",
    "hash_attribution_actor",
    "build_model_attribution_headers",
    "with_model_request_context",
    "get_model_request_context",
    "RateLimiter",
    "create_rate_limiter",
    "TieredRateLimiter",
    "create_tiered_rate_limiter",
]

_MAX_HEADER_LENGTH = 4096
_MAX_URL_LENGTH = 8192
_HEX_SHA256_RE = re.compile(r"[0-9a-fA-F]{64}")
_BEARER_HEADER_RE = re.compile(r"Bearer\s+(\S+)", re.IGNORECASE)
_NUMERIC_OR_HEX_LABEL_RE = re.compile(r"(?:0x[0-9a-f]+|\d+)", re.IGNORECASE)

_RFC1918_NETWORKS = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)
_CGNAT_NETWORK = ipaddress.IPv4Network("100.64.0.0/10")
_IPV4_ALWAYS_BLOCKED_NETWORKS = (
    ipaddress.IPv4Network("0.0.0.0/8"),
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv4Network("192.0.0.0/24"),
    ipaddress.IPv4Network("192.0.2.0/24"),
    ipaddress.IPv4Network("198.18.0.0/15"),
    ipaddress.IPv4Network("198.51.100.0/24"),
    ipaddress.IPv4Network("203.0.113.0/24"),
    ipaddress.IPv4Network("224.0.0.0/4"),
    ipaddress.IPv4Network("240.0.0.0/4"),
)

_ULA_NETWORK = ipaddress.IPv6Network("fc00::/7")
_AWS_IPV6_METADATA = ipaddress.IPv6Address("fd00:ec2::254")
_IPV6_ALWAYS_BLOCKED_NETWORKS = (
    ipaddress.IPv6Network("::/96"),
    ipaddress.IPv6Network("::ffff:0:0/96"),
    ipaddress.IPv6Network("::ffff:0:0:0/96"),
    ipaddress.IPv6Network("64:ff9b::/96"),
    ipaddress.IPv6Network("64:ff9b:1::/48"),
    ipaddress.IPv6Network("100::/64"),
    ipaddress.IPv6Network("2001::/32"),
    ipaddress.IPv6Network("2001:2::/48"),
    ipaddress.IPv6Network("2001:10::/28"),
    ipaddress.IPv6Network("2001:20::/28"),
    ipaddress.IPv6Network("2001:db8::/32"),
    ipaddress.IPv6Network("2002::/16"),
    ipaddress.IPv6Network("fe80::/10"),
    ipaddress.IPv6Network("fec0::/10"),
    ipaddress.IPv6Network("ff00::/8"),
)

_ALWAYS_BLOCKED_HOSTS = frozenset(
    {
        "localhost",
        "localhost.localdomain",
        "ip6-localhost",
        "ip6-loopback",
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "169.254.169.254",
    }
)


def _to_bytes(val: Any) -> bytes | None:
    if isinstance(val, bytes):
        return val
    if isinstance(val, str):
        return val.encode("utf-8")
    return None


def constant_time_equal(a: str | bytes | None, b: str | bytes | None) -> bool:
    """
    Compare two `str` or `bytes` values in constant time.
    Returns `False` if either input is `None`, wrong type, empty `b""`, or mismatched byte length.
    """
    buf_a = _to_bytes(a)
    buf_b = _to_bytes(b)
    if buf_a is None or buf_b is None:
        return False
    if len(buf_a) == 0 or len(buf_a) != len(buf_b):
        return False
    return hmac.compare_digest(buf_a, buf_b)


def verify_webhook_hmac(
    raw_body: str | bytes,
    signature_header: str | None,
    secret: str | None,
    *,
    prefix: str = "sha256=",
    tool: str = "webhooks.hmac",
) -> dict[str, Any]:
    """
    Verify an HMAC-SHA256 webhook signature header fail-closed in constant time.
    Never raises on untrusted caller headers; always returns an INV-LEGO-01 envelope.
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "webhooks.hmac"
    try:
        if not isinstance(secret, str) or not secret.strip():
            return error_envelope(
                "WEBHOOK_MISSING_SECRET",
                "Webhook signing secret is not configured",
                tool=safe_tool,
            )

        body_bytes = _to_bytes(raw_body)
        if body_bytes is None:
            return error_envelope(
                "WEBHOOK_INVALID_BODY",
                "Raw request body str or bytes is required",
                tool=safe_tool,
            )

        if (
            not isinstance(signature_header, str)
            or len(signature_header) == 0
            or len(signature_header) > _MAX_HEADER_LENGTH
            or "\r" in signature_header
            or "\n" in signature_header
            or "\x00" in signature_header
        ):
            return error_envelope(
                "WEBHOOK_INVALID_SIGNATURE",
                "Malformed webhook signature header",
                tool=safe_tool,
            )

        safe_prefix = prefix if isinstance(prefix, str) else str(prefix or "")
        if safe_prefix:
            if signature_header[: len(safe_prefix)].lower() != safe_prefix.lower():
                return error_envelope(
                    "WEBHOOK_INVALID_SIGNATURE",
                    "Malformed webhook signature header",
                    tool=safe_tool,
                )
            hex_digest = signature_header[len(safe_prefix) :]
        else:
            hex_digest = signature_header

        if not _HEX_SHA256_RE.fullmatch(hex_digest):
            return error_envelope(
                "WEBHOOK_INVALID_SIGNATURE",
                "Malformed webhook signature header",
                tool=safe_tool,
            )

        received_digest = bytes.fromhex(hex_digest)
        expected_digest = hmac.new(secret.encode("utf-8"), body_bytes, hashlib.sha256).digest()
        if len(received_digest) != 32 or not hmac.compare_digest(received_digest, expected_digest):
            return error_envelope(
                "WEBHOOK_INVALID_SIGNATURE",
                "Webhook HMAC signature verification failed",
                tool=safe_tool,
            )

        return ok_envelope(
            safe_tool,
            "Webhook HMAC signature verified",
            {"verified": True, "algorithm": "sha256"},
        )
    except Exception:
        return error_envelope(
            "WEBHOOK_INVALID_SIGNATURE",
            "Webhook HMAC signature verification failed",
            tool=safe_tool,
        )


def verify_bearer_token(
    auth_header: str | None,
    expected_secret: str | None,
    *,
    tool: str = "webhooks.bearer",
) -> dict[str, Any]:
    """
    Verify an HTTP `Authorization: Bearer <token>` header fail-closed.
    Pre-hashes both candidate token and expected secret with SHA-256 before `hmac.compare_digest`
    so secret length never leaks via timing side-channels.
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "webhooks.bearer"
    try:
        if not isinstance(expected_secret, str) or not expected_secret.strip():
            return error_envelope(
                "AUTH_MISSING_SECRET",
                "Bearer authentication secret is not configured",
                tool=safe_tool,
            )

        if (
            not isinstance(auth_header, str)
            or len(auth_header) == 0
            or len(auth_header) > _MAX_HEADER_LENGTH
            or "\r" in auth_header
            or "\n" in auth_header
            or "\x00" in auth_header
        ):
            return error_envelope(
                "AUTH_INVALID_HEADER",
                "Malformed Authorization Bearer header",
                tool=safe_tool,
            )

        match = _BEARER_HEADER_RE.fullmatch(auth_header)
        if not match:
            return error_envelope(
                "AUTH_INVALID_HEADER",
                "Malformed Authorization Bearer header",
                tool=safe_tool,
            )

        token_digest = hashlib.sha256(match.group(1).encode("utf-8")).digest()
        expected_digest = hashlib.sha256(expected_secret.encode("utf-8")).digest()
        if not hmac.compare_digest(token_digest, expected_digest):
            return error_envelope("AUTH_UNAUTHORIZED", "Invalid bearer token", tool=safe_tool)

        return ok_envelope(
            safe_tool,
            "Bearer token verified",
            {"verified": True, "provider": "bearer"},
        )
    except Exception:
        return error_envelope(
            "AUTH_INVALID_HEADER",
            "Malformed Authorization Bearer header",
            tool=safe_tool,
        )


def is_private_or_reserved_ip(
    ip_str: str,
    *,
    allow_private_lan: bool = False,
    allow_tailscale: bool = False,
) -> bool:
    """
    Fail-closed IPv4/IPv6 SSRF classifier.
    Blocks malformed/non-canonical literals, loopback, link-local / cloud metadata (`169.254.169.254`,
    `fd00:ec2::254`), multicast, unspecified, reserved, IPv4-mapped/6to4/Teredo transition prefixes,
    Tailscale CGNAT (`100.64.0.0/10` unless `allow_tailscale=True`), and RFC1918/ULA unless
    `allow_private_lan=True`.
    """
    if not isinstance(ip_str, str):
        return True
    clean = ip_str.strip()
    if not clean or "%" in clean or any(ch.isspace() for ch in clean):
        return True
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1]

    try:
        addr = ipaddress.ip_address(clean)
    except ValueError:
        return True

    if isinstance(addr, ipaddress.IPv4Address):
        if (
            addr.is_loopback
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_unspecified
            or addr.is_reserved
            or any(addr in net for net in _IPV4_ALWAYS_BLOCKED_NETWORKS)
        ):
            return True
        if addr in _CGNAT_NETWORK:
            return not bool(allow_tailscale)
        if any(addr in net for net in _RFC1918_NETWORKS):
            return not bool(allow_private_lan)
        return not addr.is_global

    # IPv6Address
    if (
        addr == _AWS_IPV6_METADATA
        or addr.ipv4_mapped is not None
        or addr.sixtofour is not None
        or addr.teredo is not None
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_site_local
        or addr.is_multicast
        or addr.is_unspecified
        or addr.is_reserved
        or any(addr in net for net in _IPV6_ALWAYS_BLOCKED_NETWORKS)
    ):
        return True

    if addr in _ULA_NETWORK:
        return not bool(allow_private_lan)

    return not addr.is_global


def _is_host_allowed(host_norm: str, allowed_hosts: Sequence[str]) -> bool:
    for entry in allowed_hosts:
        if not isinstance(entry, str) or not entry.strip():
            continue
        pattern = entry.strip().lower().rstrip(".")
        if pattern.startswith("*.") and len(pattern) > 2:
            suffix = pattern[1:]  # ".example.com"
            if host_norm.endswith(suffix) and len(host_norm) > len(suffix):
                return True
        elif host_norm == pattern:
            return True
    return False


def _looks_like_noncanonical_ip_literal(host_norm: str) -> bool:
    parts = host_norm.split(".")
    return bool(parts) and all(_NUMERIC_OR_HEX_LABEL_RE.fullmatch(part) is not None for part in parts)


def validate_outbound_url(
    raw_url: str,
    *,
    allowed_protocols: Sequence[str] = ("https", "http"),
    allow_private_lan: bool = False,
    allow_tailscale: bool = False,
    allowed_hosts: Sequence[str] | None = None,
    lookup_fn: Callable[[str], Sequence[str]] | None = None,
    tool: str = "security.ssrf",
) -> dict[str, Any]:
    """
    Validate an outbound URL against SSRF, URL credential smuggling, cloud metadata endpoints,
    and multi-record DNS rebinding without raising exceptions.
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "security.ssrf"
    try:
        if not isinstance(raw_url, str):
            return error_envelope("SSRF_INVALID_URL", "Outbound URL must be a string", tool=safe_tool)

        trimmed_url = raw_url.strip()
        if (
            not trimmed_url
            or len(trimmed_url) > _MAX_URL_LENGTH
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed_url)
        ):
            return error_envelope("SSRF_INVALID_URL", "Invalid or malformed outbound URL", tool=safe_tool)

        authority_part = trimmed_url.split("?", 1)[0].split("#", 1)[0]
        if "\\" in authority_part:
            return error_envelope(
                "SSRF_INVALID_URL",
                "Backslashes are forbidden in URL authority/path",
                tool=safe_tool,
            )

        parsed = urlsplit(trimmed_url)
        scheme = parsed.scheme.lower().rstrip(":")
        if not scheme:
            return error_envelope("SSRF_INVALID_URL", "Outbound URL is missing a scheme", tool=safe_tool)

        normalized_protocols = {
            str(proto).strip().lower().rstrip(":")
            for proto in allowed_protocols
            if isinstance(proto, str) and proto.strip()
        }
        if scheme not in normalized_protocols:
            return error_envelope(
                "SSRF_BLOCKED_PROTOCOL",
                f"Outbound URL protocol '{scheme}' is not permitted",
                tool=safe_tool,
            )

        if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
            return error_envelope(
                "SSRF_CREDENTIALS_FORBIDDEN",
                "Embedded credentials in outbound URLs are forbidden",
                tool=safe_tool,
            )

        raw_hostname = parsed.hostname
        if not raw_hostname:
            return error_envelope("SSRF_INVALID_URL", "Outbound URL is missing a hostname", tool=safe_tool)

        if "%" in raw_hostname or any(ch.isspace() for ch in raw_hostname):
            return error_envelope("SSRF_INVALID_URL", "Malformed outbound URL hostname", tool=safe_tool)

        host_norm = raw_hostname.strip().lower().rstrip(".")
        if not host_norm:
            return error_envelope("SSRF_INVALID_URL", "Outbound URL is missing a hostname", tool=safe_tool)

        try:
            explicit_port = parsed.port
        except ValueError:
            return error_envelope("SSRF_INVALID_URL", "Invalid outbound URL port", tool=safe_tool)

        if explicit_port is not None and not (1 <= explicit_port <= 65535):
            return error_envelope("SSRF_INVALID_URL", "Outbound URL port out of range", tool=safe_tool)

        effective_port = (
            explicit_port
            if explicit_port is not None
            else (443 if scheme == "https" else 80 if scheme == "http" else None)
        )

        if (
            host_norm in _ALWAYS_BLOCKED_HOSTS
            or host_norm.endswith(".localhost")
            or host_norm.endswith(".metadata.google.internal")
        ):
            return error_envelope(
                "SSRF_PRIVATE_IP",
                f"Blocked loopback or cloud metadata host: {raw_hostname}",
                {"hostname": host_norm},
                tool=safe_tool,
            )

        if allowed_hosts is not None and not _is_host_allowed(host_norm, allowed_hosts):
            return error_envelope(
                "SSRF_HOST_NOT_ALLOWED",
                f"Host '{raw_hostname}' is not in allowed_hosts",
                {"hostname": host_norm},
                tool=safe_tool,
            )

        # Direct IP literal check before DNS lookup
        literal_ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
        try:
            literal_ip = ipaddress.ip_address(host_norm)
        except ValueError:
            if _looks_like_noncanonical_ip_literal(host_norm):
                return error_envelope(
                    "SSRF_PRIVATE_IP",
                    f"Blocked non-canonical IP literal: {raw_hostname}",
                    {"hostname": host_norm},
                    tool=safe_tool,
                )

        if literal_ip is not None:
            canonical_ip = str(literal_ip)
            if is_private_or_reserved_ip(
                canonical_ip,
                allow_private_lan=allow_private_lan,
                allow_tailscale=allow_tailscale,
            ):
                return error_envelope(
                    "SSRF_PRIVATE_IP",
                    f"Blocked private or reserved IP address: {canonical_ip}",
                    {"hostname": host_norm, "blocked_ip": canonical_ip},
                    tool=safe_tool,
                )
            return ok_envelope(
                safe_tool,
                f"Validated outbound URL for {host_norm}",
                {
                    "url": trimmed_url,
                    "scheme": scheme,
                    "hostname": host_norm,
                    "port": effective_port,
                    "resolved_addresses": [canonical_ip],
                },
            )

        # Resolve all DNS records and fail closed if ANY record is private/reserved
        try:
            if lookup_fn is not None:
                raw_records = lookup_fn(host_norm)
                if raw_records is None or isinstance(raw_records, (str, bytes)):
                    raise ValueError("lookup_fn must return a sequence of IP strings")
                resolved_addresses = list(
                    dict.fromkeys(
                        ip.strip()
                        for ip in raw_records
                        if isinstance(ip, str) and ip.strip()
                    )
                )
            else:
                addr_infos = socket.getaddrinfo(
                    host_norm,
                    effective_port or 0,
                    type=socket.SOCK_STREAM,
                )
                resolved_addresses = list(
                    dict.fromkeys(
                        str(info[4][0])
                        for info in addr_infos
                        if info and len(info) >= 5 and info[4]
                    )
                )
        except Exception as exc:
            return error_envelope(
                "SSRF_DNS_FAILED",
                f"DNS resolution failed for '{raw_hostname}': {exc}",
                {"hostname": host_norm},
                tool=safe_tool,
            )

        if not resolved_addresses:
            return error_envelope(
                "SSRF_DNS_FAILED",
                f"DNS resolution returned no addresses for '{raw_hostname}'",
                {"hostname": host_norm},
                tool=safe_tool,
            )

        for candidate_ip in resolved_addresses:
            if is_private_or_reserved_ip(
                candidate_ip,
                allow_private_lan=allow_private_lan,
                allow_tailscale=allow_tailscale,
            ):
                return error_envelope(
                    "SSRF_PRIVATE_IP",
                    f"Host '{raw_hostname}' resolved to blocked address {candidate_ip}",
                    {
                        "hostname": host_norm,
                        "blocked_ip": candidate_ip,
                        "resolved_addresses": resolved_addresses,
                    },
                    tool=safe_tool,
                )

        return ok_envelope(
            safe_tool,
            f"Validated outbound URL for {host_norm}",
            {
                "url": trimmed_url,
                "scheme": scheme,
                "hostname": host_norm,
                "port": effective_port,
                "resolved_addresses": resolved_addresses,
            },
        )
    except Exception:
        return error_envelope("SSRF_INVALID_URL", "Invalid or malformed outbound URL", tool=safe_tool)


# ============================================================================
# Harvested QM Security Primitives: Multi-Encoding Secret Masking,
# Zero-Dependency HMAC Capability Tokens & Privacy-Preserving Attribution
# ============================================================================

DEFAULT_NON_SECRET_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "SHELL",
        "PWD",
        "OLDPWD",
        "LANG",
        "LC_ALL",
        "TERM",
        "TZ",
        "NODE_ENV",
        "HOSTNAME",
        "AGENT_API_URL",
        "MODEL_GATEWAY_URL",
        "AWS_REGION",
        "AWS_DEFAULT_REGION",
        "PYTHONUNBUFFERED",
        "NO_PROXY",
        "no_proxy",
        "NODE_USE_ENV_PROXY",
        "GIT_HTTP_PROXY_AUTHMETHOD",
    }
)

_DEFAULT_MIN_MASKABLE_LENGTH = 8
_CAPABILITY_MAX_CLAIMS_BYTES = 1024 * 1024
_CAPABILITY_COMPRESS_THRESHOLD_BYTES = 4096
_CAPABILITY_MAX_TOKEN_BYTES = 1536 * 1024
_CAPABILITY_TOKEN_TYP = "krusch-cap+jwt"
_STRICT_BASE64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_SAFE_LABEL_RE = re.compile(r"[^A-Za-z0-9_.-]")
_ATTRIBUTION_HEADER_VALUE_RE = re.compile(r"^[\x21-\x7e]{1,256}$")
_RESERVED_ATTRIBUTION_HEADERS = frozenset(
    {
        "x-actor-hash",
        "x-scope-hash",
        "x-scope-id",
        "x-session-id",
        "x-origin",
        "x-purpose",
        "x-qm-actor",
        "x-qm-scope",
        "x-qm-session-id",
        "x-qm-origin",
        "x-qm-purpose",
    }
)

PORTAL_ONLY_ACTIONS: frozenset[str] = frozenset(
    {"admin_grant", "impersonate", "approve_command"}
)

MODEL_ATTRIBUTION_PURPOSES: frozenset[str] = frozenset(
    {
        "turn",
        "detect",
        "compaction",
        "title",
        "judge",
        "ambient_judge",
        "approval_summary",
        "security_screen",
        "memory_capture",
        "memory_classification",
        "embedding",
        "decision",
        "browser",
        "probe",
        "sandbox",
    }
)


def _normalize_non_secret_keys(custom_keys: Iterable[str] | None, *, use_default: bool = True) -> set[str]:
    if custom_keys is None:
        return set(DEFAULT_NON_SECRET_ENV_KEYS) if use_default else set()
    base = set(DEFAULT_NON_SECRET_ENV_KEYS) if use_default else set()
    for k in custom_keys:
        base.add(str(k))
    return base


def extract_secret_env(
    env: Mapping[str, Any] | None,
    fields: Sequence[Mapping[str, Any]] | None = None,
    *,
    non_secret_keys: Iterable[str] | None = None,
    clear_default_non_secrets: bool = False,
) -> dict[str, str]:
    """Extract secret-bearing env entries while stripping non-secret keys and honoring field descriptors."""
    non_secrets = _normalize_non_secret_keys(non_secret_keys, use_default=not clear_default_non_secrets)
    raw_map: dict[str, str] = {}
    if isinstance(env, Mapping):
        for k, v in env.items():
            if isinstance(v, str):
                raw_map[str(k)] = v

    secrets = {k: v for k, v in raw_map.items() if k not in non_secrets}
    if fields:
        injected = [
            f
            for f in fields
            if isinstance(f, Mapping)
            and isinstance(f.get("key"), str)
            and isinstance(f.get("value"), str)
            and raw_map.get(f["key"]) == f["value"]
        ]
        for field in injected:
            if field.get("secret") is False:
                secrets.pop(field["key"], None)
        for field in injected:
            if field.get("secret") is not False:
                secrets[field["key"]] = field["value"]
    return secrets


def create_secret_value_masker(
    env_or_values: Mapping[str, Any] | Iterable[str] | str | None,
    *,
    min_length: int = _DEFAULT_MIN_MASKABLE_LENGTH,
    non_secret_keys: Iterable[str] | None = None,
    clear_default_non_secrets: bool = False,
    anonymous_label: str = "credential",
) -> Callable[[Any], str]:
    """
    Build a zero-regex, longest-first secret value masker covering raw UTF-8,
    percent-encoded, form-encoded (`+`), unpadded base64, and unpadded base64url variants.
    """
    effective_min = min_length if isinstance(min_length, int) and not isinstance(min_length, bool) and min_length >= 1 else _DEFAULT_MIN_MASKABLE_LENGTH
    non_secrets = _normalize_non_secret_keys(non_secret_keys, use_default=not clear_default_non_secrets)
    anon = anonymous_label.strip() if isinstance(anonymous_label, str) and anonymous_label.strip() else "credential"

    pairs: list[tuple[str, str]] = []
    if isinstance(env_or_values, str):
        if len(env_or_values) >= effective_min:
            pairs.append((anon, env_or_values))
    elif isinstance(env_or_values, Mapping):
        for k, v in env_or_values.items():
            key = str(k)
            if key not in non_secrets and isinstance(v, str) and len(v) >= effective_min:
                pairs.append((key, v))
    elif env_or_values is not None:
        for v in env_or_values:
            if isinstance(v, str) and len(v) >= effective_min:
                pairs.append((anon, v))

    def _sanitize_label(raw: Any) -> str:
        cleaned = _SAFE_LABEL_RE.sub("_", str(raw or "")).strip("_")
        return cleaned or "credential"

    variant_map: dict[str, str] = {}

    def _register(needle: str, label: str) -> None:
        if len(needle) >= effective_min and needle not in variant_map:
            variant_map[needle] = label

    for key, value in pairs:
        safe_label = _sanitize_label(key)
        _register(value, safe_label)
        uri = quote(value, safe="-_.~")
        if uri != value:
            _register(uri, safe_label)
        form_enc = quote_plus(value)
        if form_enc != value:
            _register(form_enc, safe_label)
        json_esc = json.dumps(value, ensure_ascii=False)[1:-1]
        if json_esc != value:
            _register(json_esc, safe_label)
        json_esc_ascii = json.dumps(value, ensure_ascii=True)[1:-1]
        if json_esc_ascii != value:
            _register(json_esc_ascii, safe_label)
        raw_bytes = value.encode("utf-8")
        b64 = base64.b64encode(raw_bytes).decode("ascii").rstrip("=")
        b64url = base64.urlsafe_b64encode(raw_bytes).decode("ascii").rstrip("=")
        _register(b64, safe_label)
        _register(b64url, safe_label)

    if not variant_map:
        return lambda text: "" if text is None else str(text)

    ordered_variants = sorted(variant_map.items(), key=lambda item: len(item[0]), reverse=True)

    def _mask(text: Any) -> str:
        if text is None:
            return ""
        out = str(text)
        if len(out) < effective_min:
            return out
        matches: list[tuple[int, int, str]] = []
        for needle, label in ordered_variants:
            start = out.find(needle)
            n_len = len(needle)
            while start != -1:
                matches.append((start, start + n_len, label))
                start = out.find(needle, start + 1)
        if not matches:
            return out
        matches.sort(key=lambda item: (item[0], -(item[1] - item[0])))
        merged: list[list[Any]] = []
        for start, end, label in matches:
            if not merged or start >= merged[-1][1]:
                merged.append([start, end, [label]])
            elif end > merged[-1][1]:
                merged[-1][1] = end
                if label not in merged[-1][2]:
                    merged[-1][2].append(label)
        parts: list[str] = []
        cursor = 0
        for start, end, labels in merged:
            if start > cursor:
                parts.append(out[cursor:start])
            parts.append(f"<redacted:{'+'.join(labels)}>")
            cursor = end
        if cursor < len(out):
            parts.append(out[cursor:])
        return "".join(parts)

    return _mask


class MaskedExecutionError(RuntimeError):
    """Execution error wrapper scrubbing message, traceback, name, and code while suppressing raw exception chaining."""

    def __init__(
        self,
        original: Any,
        mask: Callable[[Any], str],
        message: str | None = None,
        *,
        traceback_text: str | None = None,
    ) -> None:
        apply_mask = mask if callable(mask) else (lambda t: "" if t is None else str(t))
        raw_message = (
            str(message)
            if message is not None
            else str(original) if original is not None else "Execution failed"
        )
        super().__init__(apply_mask(raw_message))
        self.__suppress_context__ = True
        self.__cause__ = None
        orig_name = type(original).__name__ if isinstance(original, BaseException) else "Error"
        self.original_name = apply_mask(orig_name)
        raw_code = getattr(original, "code", None)
        self.code = apply_mask(raw_code) if isinstance(raw_code, str) else raw_code
        self.masked_traceback = apply_mask(traceback_text) if isinstance(traceback_text, str) else None


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _b64url_decode_strict(encoded: str) -> bytes | None:
    if (
        not isinstance(encoded, str)
        or not encoded
        or len(encoded) % 4 == 1
        or not _STRICT_BASE64URL_RE.fullmatch(encoded)
    ):
        return None
    pad = (-len(encoded)) % 4
    try:
        raw = base64.urlsafe_b64decode(encoded + ("=" * pad))
    except Exception:
        return None
    if _b64url_encode(raw) != encoded:
        return None
    return raw


def _derive_capability_signing_key(secret: str) -> bytes:
    return hmac.new(secret.encode("utf-8"), b"krusch-capability-token:v1", hashlib.sha256).digest()


def _reject_json_constant(val: str) -> Any:
    raise ValueError(f"Unsupported JSON constant: {val}")


def derive_signing_key_id(secret: str) -> str:
    """Derive a deterministic 8-character base64url key identifier (`kid`) from a secret."""
    if not isinstance(secret, str) or not secret:
        raise TypeError("derive_signing_key_id requires a non-empty secret string.")
    digest = hmac.new(secret.encode("utf-8"), b"krusch-signing-key-id", hashlib.sha256).digest()
    return _b64url_encode(digest)[:8]


def narrow_capability_authority(claims: Mapping[str, Any]) -> dict[str, Any]:
    """
    Narrow capability claims once at token-mint time:
    - Strips truthy `personAuthority` (`False`) whenever `internalAudience is not True`
    - Rejects non-list/tuple `actions`/`capabilities` fail-closed and strips case-insensitive `PORTAL_ONLY_ACTIONS`
    """
    if not isinstance(claims, Mapping):
        raise TypeError("narrow_capability_authority requires a mapping of claims.")
    copy = dict(claims)
    authority_narrowed = False
    stripped_portal: list[str] = []

    if copy.get("internalAudience") is not True and bool(copy.get("personAuthority")):
        copy["personAuthority"] = False
        authority_narrowed = True

    for field in ("actions", "capabilities"):
        val = copy.get(field)
        if val is None:
            continue
        if isinstance(val, (str, bytes)) or not isinstance(val, (list, tuple)):
            raise TypeError(f"Capability claim '{field}' must be a list or tuple of strings.")
        kept: list[str] = []
        for entry in val:
            if not isinstance(entry, str):
                raise TypeError(f"Capability claim '{field}' entries must be strings.")
            name = entry.strip()
            if not name:
                continue
            low = name.lower()
            if low in PORTAL_ONLY_ACTIONS:
                if low not in stripped_portal:
                    stripped_portal.append(low)
            else:
                kept.append(name)
        copy[field] = kept

    return {
        "claims": copy,
        "stripped_portal_actions": stripped_portal,
        "authority_narrowed": authority_narrowed,
    }


def mint_capability_token(
    claims: Mapping[str, Any],
    secret: str,
    *,
    ttl_ms: int = 3_600_000,
    allow_non_expiring: bool = False,
    compress: bool = False,
    compress_threshold_bytes: int = _CAPABILITY_COMPRESS_THRESHOLD_BYTES,
    max_claims_bytes: int = _CAPABILITY_MAX_CLAIMS_BYTES,
    reject_portal_only_actions: bool = True,
    now_ms: int | float | None = None,
) -> str:
    """Mint a compact stdlib-only HS256 capability token with domain-separated key, `typ`, `kid`, optional raw-DEFLATE, and portal-only wall."""
    if not isinstance(secret, str) or not secret:
        raise TypeError("mint_capability_token requires a non-empty secret.")
    if not isinstance(claims, Mapping):
        raise TypeError("mint_capability_token requires a claims mapping.")
    if isinstance(ttl_ms, bool) or not isinstance(ttl_ms, (int, float)) or not math.isfinite(ttl_ms) or ttl_ms < 0:
        raise ValueError("Capability token ttl_ms must be a non-negative finite number.")
    if now_ms is not None and (isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) or not math.isfinite(now_ms) or now_ms < 0):
        raise ValueError("Capability token now_ms must be a non-negative finite number.")

    narrowed_res = narrow_capability_authority(claims)
    narrowed = narrowed_res["claims"]
    stripped = narrowed_res["stripped_portal_actions"]
    if reject_portal_only_actions and stripped:
        raise ValueError(f"Portal-only actions cannot be granted in a capability token: {', '.join(stripped)}")

    now_val = float(now_ms) if now_ms is not None else time.time() * 1000.0
    exp = narrowed.get("exp")
    if exp is None:
        if ttl_ms == 0:
            if not allow_non_expiring:
                raise ValueError("Non-expiring capability tokens require allow_non_expiring=True.")
            exp = 0
        else:
            exp = int((now_val + ttl_ms) // 1000)
    elif isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp) or exp < 0:
        raise TypeError("Capability token exp must be a non-negative finite number.")
    elif exp == 0 and not allow_non_expiring:
        raise ValueError("Non-expiring capability tokens (exp=0) require allow_non_expiring=True.")

    nbf = narrowed.get("nbf")
    if nbf is not None and (isinstance(nbf, bool) or not isinstance(nbf, (int, float)) or not math.isfinite(nbf) or nbf < 0):
        raise TypeError("Capability token nbf must be a non-negative finite number.")

    payload_obj = {**narrowed, "iat": narrowed.get("iat", int(now_val // 1000)), "exp": exp}
    cap_bytes = min(_CAPABILITY_MAX_CLAIMS_BYTES, max(1, int(max_claims_bytes)))
    raw_bytes = json.dumps(payload_obj, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(raw_bytes) > cap_bytes:
        raise ValueError(f"Capability claims ({len(raw_bytes)} bytes) exceed {cap_bytes}-byte limit.")

    should_compress = bool(compress) and len(raw_bytes) > max(0, int(compress_threshold_bytes))
    header: dict[str, Any] = {
        "alg": "HS256",
        "typ": _CAPABILITY_TOKEN_TYP,
        "kid": derive_signing_key_id(secret),
    }
    if should_compress:
        header["zip"] = "DEF"
        comp = zlib.compressobj(level=zlib.Z_DEFAULT_COMPRESSION, wbits=-zlib.MAX_WBITS)
        body_bytes = comp.compress(raw_bytes) + comp.flush()
    else:
        body_bytes = raw_bytes

    header_b64 = _b64url_encode(json.dumps(header, separators=(",", ":"), allow_nan=False).encode("utf-8"))
    payload_b64 = _b64url_encode(body_bytes)
    signing_input = f"{header_b64}.{payload_b64}"
    signing_key = _derive_capability_signing_key(secret)
    sig_bytes = hmac.new(signing_key, signing_input.encode("ascii"), hashlib.sha256).digest()
    return f"{signing_input}.{_b64url_encode(sig_bytes)}"


def verify_capability_token(
    token: Any,
    secret_or_secrets: Any,
    *,
    expected_audience: str | None = None,
    allow_non_expiring: bool = False,
    reject_portal_only_actions: bool = True,
    max_claims_bytes: int = _CAPABILITY_MAX_CLAIMS_BYTES,
    clock_skew_seconds: int = 0,
    now_ms: int | float | None = None,
) -> dict[str, Any]:
    """Verify a compact HS256 capability token fail-closed with canonical base64url, domain-separated HMAC, and safe raw-DEFLATE."""

    def _fail(err: str, kid: str | None = None, compressed: bool = False) -> dict[str, Any]:
        return {"ok": False, "claims": None, "kid": kid, "compressed": compressed, "error": err}

    if not isinstance(token, str) or not token or len(token) > _CAPABILITY_MAX_TOKEN_BYTES:
        return _fail("INVALID_TOKEN_FORMAT")
    if any(ch.isspace() or ch == "\x00" for ch in token):
        return _fail("INVALID_TOKEN_FORMAT")

    if isinstance(secret_or_secrets, str):
        raw_secrets: list[Any] = [secret_or_secrets]
    elif isinstance(secret_or_secrets, (list, tuple)):
        raw_secrets = list(secret_or_secrets)
    else:
        return _fail("MISSING_VERIFY_SECRET")
    secrets = [s for s in raw_secrets if isinstance(s, str) and s]
    if not secrets:
        return _fail("MISSING_VERIFY_SECRET")

    if now_ms is not None and (isinstance(now_ms, bool) or not isinstance(now_ms, (int, float)) or not math.isfinite(now_ms) or now_ms < 0):
        return _fail("INVALID_CLOCK_OPTIONS")
    if isinstance(clock_skew_seconds, bool) or not isinstance(clock_skew_seconds, (int, float)) or not math.isfinite(clock_skew_seconds) or clock_skew_seconds < 0:
        return _fail("INVALID_CLOCK_OPTIONS")

    parts = token.split(".")
    if len(parts) != 3 or not all(parts):
        return _fail("INVALID_TOKEN_FORMAT")
    header_b64, payload_b64, sig_b64 = parts

    header_bytes = _b64url_decode_strict(header_b64)
    raw_payload = _b64url_decode_strict(payload_b64)
    received_sig = _b64url_decode_strict(sig_b64)
    if header_bytes is None or raw_payload is None or received_sig is None:
        return _fail("INVALID_TOKEN_FORMAT")

    try:
        header = json.loads(header_bytes.decode("utf-8"), parse_constant=_reject_json_constant)
    except Exception:
        return _fail("MALFORMED_HEADER")
    if not isinstance(header, dict):
        return _fail("MALFORMED_HEADER")
    if header.get("alg") != "HS256":
        return _fail("UNSUPPORTED_ALGORITHM")
    if header.get("typ") != _CAPABILITY_TOKEN_TYP:
        return _fail("INVALID_TOKEN_TYPE")
    if header.get("zip") not in (None, "DEF"):
        return _fail("UNSUPPORTED_COMPRESSION")

    kid = header.get("kid") if isinstance(header.get("kid"), str) and header.get("kid") else None
    compressed = header.get("zip") == "DEF"

    if len(received_sig) != 32:
        return _fail("INVALID_SIGNATURE", kid, compressed)

    # Evaluate all candidate secrets without early exit to avoid key-slot timing leakage
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    matched = False
    for secret in secrets:
        expected_sig = hmac.new(_derive_capability_signing_key(secret), signing_input, hashlib.sha256).digest()
        matched |= hmac.compare_digest(received_sig, expected_sig)
    if not matched:
        return _fail("INVALID_SIGNATURE", kid, compressed)

    if isinstance(max_claims_bytes, bool) or not isinstance(max_claims_bytes, (int, float)) or not math.isfinite(max_claims_bytes) or max_claims_bytes <= 0:
        cap_bytes = _CAPABILITY_MAX_CLAIMS_BYTES
    else:
        cap_bytes = min(_CAPABILITY_MAX_CLAIMS_BYTES, max(1, int(max_claims_bytes)))

    try:
        if compressed:
            decomp = zlib.decompressobj(-zlib.MAX_WBITS)
            payload_bytes = decomp.decompress(raw_payload, cap_bytes + 1)
            if len(payload_bytes) > cap_bytes or decomp.unconsumed_tail:
                return _fail("CLAIMS_TOO_LARGE", kid, compressed)
            if not decomp.eof or decomp.unused_data:
                return _fail("DECOMPRESS_FAILED", kid, compressed)
        else:
            if len(raw_payload) > cap_bytes:
                return _fail("CLAIMS_TOO_LARGE", kid, compressed)
            payload_bytes = raw_payload
    except Exception:
        return _fail("DECOMPRESS_FAILED", kid, compressed)

    try:
        claims = json.loads(payload_bytes.decode("utf-8"), parse_constant=_reject_json_constant)
    except Exception:
        return _fail("MALFORMED_CLAIMS", kid, compressed)
    if not isinstance(claims, dict):
        return _fail("MALFORMED_CLAIMS", kid, compressed)

    exp = claims.get("exp")
    if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp) or exp < 0:
        return _fail("INVALID_EXPIRY", kid, compressed)
    now_sec = int((float(now_ms) if now_ms is not None else time.time() * 1000.0) // 1000)
    skew = int(clock_skew_seconds)
    if exp == 0:
        if not allow_non_expiring:
            return _fail("NON_EXPIRING_FORBIDDEN", kid, compressed)
    elif now_sec > exp + skew:
        return _fail("TOKEN_EXPIRED", kid, compressed)

    if "nbf" in claims and claims["nbf"] is not None:
        nbf = claims["nbf"]
        if isinstance(nbf, bool) or not isinstance(nbf, (int, float)) or not math.isfinite(nbf) or nbf < 0:
            return _fail("INVALID_NBF", kid, compressed)
        if now_sec + skew < nbf:
            return _fail("TOKEN_NOT_YET_VALID", kid, compressed)

    if expected_audience is not None:
        if not isinstance(expected_audience, str) or not expected_audience:
            return _fail("AUDIENCE_MISMATCH", kid, compressed)
        aud = claims.get("aud")
        aud_ok = (expected_audience in aud) if isinstance(aud, list) else (aud == expected_audience)
        if not aud_ok:
            return _fail("AUDIENCE_MISMATCH", kid, compressed)

    if claims.get("internalAudience") is not True and bool(claims.get("personAuthority")):
        return _fail("PERSON_AUTHORITY_AUDIENCE_VIOLATION", kid, compressed)

    if reject_portal_only_actions:
        for field in ("actions", "capabilities"):
            vals = claims.get(field)
            if vals is None:
                continue
            if not isinstance(vals, list):
                return _fail("INVALID_ACTIONS_SHAPE", kid, compressed)
            for act in vals:
                if not isinstance(act, str):
                    return _fail("INVALID_ACTIONS_SHAPE", kid, compressed)
                if act.strip().lower() in PORTAL_ONLY_ACTIONS:
                    return _fail("PORTAL_ONLY_ACTION_FORBIDDEN", kid, compressed)

    return {"ok": True, "claims": claims, "kid": kid, "compressed": compressed, "error": None}


def hash_attribution_actor(principal_id: str, secret: str) -> str:
    """Compute a domain-separated, privacy-preserving 32-hex HMAC-SHA256 actor hash."""
    if not isinstance(principal_id, str) or not principal_id.strip():
        raise TypeError("hash_attribution_actor requires a non-empty principal_id.")
    if not isinstance(secret, str) or not secret:
        raise TypeError("hash_attribution_actor requires a non-empty secret.")
    msg = f"krusch-attr-actor:v1:{principal_id.strip()}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:32]


def _hash_attribution_scope(scope_id: str, secret: str) -> str:
    msg = f"krusch-attr-scope:v1:{scope_id.strip()}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()[:32]


def _safe_attr_val(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    trimmed = val.strip()
    return trimmed if _ATTRIBUTION_HEADER_VALUE_RE.fullmatch(trimmed) else None


def build_model_attribution_headers(
    context: Mapping[str, Any] | None = None,
    secret: str | None = None,
    *,
    api_key_header: str | None = None,
    hash_all_scopes: bool = False,
    allowed_purposes: Iterable[str] | None = None,
) -> dict[str, str]:
    """
    Build validated ASCII model/proxy attribution headers without leaking raw user identities.
    Defaults to active `get_model_request_context()` when `context` is `None`.
    """
    if isinstance(api_key_header, str) and api_key_header.strip().lower() in _RESERVED_ATTRIBUTION_HEADERS:
        raise ValueError(f"api_key_header '{api_key_header}' collides with a reserved attribution header.")

    if context is None:
        ctx: Mapping[str, Any] = get_model_request_context()
    elif isinstance(context, Mapping):
        ctx = context
    else:
        ctx = {}

    headers: dict[str, str] = {}
    has_secret = isinstance(secret, str) and len(secret) > 0

    session_id = _safe_attr_val(ctx.get("session_id") or ctx.get("sessionId"))
    if session_id:
        headers["x-session-id"] = session_id

    actor_id = ctx.get("actor_id") or ctx.get("actorId")
    if isinstance(actor_id, str) and actor_id.strip():
        if not has_secret:
            raise ValueError("Attribution secret is required when actor_id is present.")
        headers["x-actor-hash"] = hash_attribution_actor(actor_id, secret)  # type: ignore[arg-type]

    scope_id = ctx.get("scope_id") or ctx.get("scopeId")
    if isinstance(scope_id, str) and scope_id.strip():
        raw_scope = scope_id.strip()
        if raw_scope.lower().startswith("personal:") or hash_all_scopes:
            if not has_secret:
                raise ValueError("Attribution secret is required to hash personal or private scope_id.")
            headers["x-scope-hash"] = _hash_attribution_scope(raw_scope, secret)  # type: ignore[arg-type]
        else:
            safe_scope = _safe_attr_val(raw_scope)
            if safe_scope:
                headers["x-scope-id"] = safe_scope

    origin = _safe_attr_val(ctx.get("origin"))
    if origin:
        headers["x-origin"] = origin

    purpose_raw = ctx.get("purpose")
    if isinstance(purpose_raw, str) and purpose_raw.strip():
        purpose = purpose_raw.strip()
        allowlist = {str(p) for p in allowed_purposes} if allowed_purposes is not None else MODEL_ATTRIBUTION_PURPOSES
        if purpose in allowlist and _ATTRIBUTION_HEADER_VALUE_RE.fullmatch(purpose):
            headers["x-purpose"] = purpose

    return headers


_MODEL_REQUEST_CONTEXT: contextvars.ContextVar[Mapping[str, Any]] = contextvars.ContextVar(
    "krusch_model_request_context",
    default=MappingProxyType({}),
)


_ATTRIBUTION_ALIAS_PAIRS: tuple[tuple[str, str], ...] = (
    ("session_id", "sessionId"),
    ("actor_id", "actorId"),
    ("scope_id", "scopeId"),
)


def _normalize_attribution_context(raw: Mapping[str, Any]) -> dict[str, Any]:
    normalized = dict(raw)
    for canonical, alias in _ATTRIBUTION_ALIAS_PAIRS:
        if alias in normalized:
            alias_val = normalized.pop(alias)
            if canonical not in normalized or normalized[canonical] in (None, ""):
                normalized[canonical] = alias_val
    return normalized


@contextlib.contextmanager
def with_model_request_context(context: Mapping[str, Any]) -> Iterator[Mapping[str, Any]]:
    """Context manager propagating model attribution context across sync/async call stacks."""
    parent = _normalize_attribution_context(_MODEL_REQUEST_CONTEXT.get())
    child = _normalize_attribution_context(context) if isinstance(context, Mapping) else {}
    merged = MappingProxyType({**parent, **child})
    token = _MODEL_REQUEST_CONTEXT.set(merged)
    try:
        yield merged
    finally:
        _MODEL_REQUEST_CONTEXT.reset(token)


def get_model_request_context() -> Mapping[str, Any]:
    """Return the currently active model request attribution context."""
    return _MODEL_REQUEST_CONTEXT.get()


# ---------------------------------------------------------------------------
# Bounded Rate Limiter with 4xx Quota Refund & Multi-Bucket Tier Composition
# ---------------------------------------------------------------------------


def _sanitize_positive_int(value: Any, default: int, minimum: int = 1) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and value >= minimum:
        return value
    if isinstance(value, float) and math.isfinite(value) and int(value) >= minimum:
        return int(value)
    return default


def _normalize_bucket_key(raw_key: Any) -> str:
    if isinstance(raw_key, str) and raw_key.strip():
        return raw_key.strip()[:256]
    return "anonymous"


class RateLimiter:
    """Bounded in-memory fixed-window rate limiter supporting safe same-window `refund()`."""

    def __init__(
        self,
        *,
        max_requests: int = 60,
        window_ms: int = 60_000,
        max_keys: int = 10_000,
        now_fn: Callable[[], float] | None = None,
        tool: str = "security.rateLimit",
    ) -> None:
        self._max = _sanitize_positive_int(max_requests, 60, 1)
        self._window_ms = _sanitize_positive_int(window_ms, 60_000, 100)
        self._max_keys = _sanitize_positive_int(max_keys, 10_000, 1)
        self._now_fn = now_fn if callable(now_fn) else (lambda: time.time() * 1000.0)
        self._tool = tool.strip() if isinstance(tool, str) and tool.strip() else "security.rateLimit"
        self._buckets: dict[str, dict[str, float]] = {}

    def _safe_now(self) -> float:
        try:
            raw = float(self._now_fn())
        except Exception:
            return time.time() * 1000.0
        return raw if math.isfinite(raw) else time.time() * 1000.0

    def _sweep_expired(self, now: float) -> None:
        expired = [k for k, entry in self._buckets.items() if now >= entry["reset_at"]]
        for k in expired:
            self._buckets.pop(k, None)

    def consume(self, raw_key: str = "anonymous", cost: int = 1) -> dict[str, Any]:
        key = _normalize_bucket_key(raw_key)
        safe_cost = _sanitize_positive_int(cost, 1, 1)
        now = self._safe_now()

        entry = self._buckets.pop(key, None)
        if entry is not None:
            if now >= entry["reset_at"]:
                entry = None
            else:
                if entry["reset_at"] - now > self._window_ms:
                    entry["reset_at"] = now + self._window_ms
                self._buckets[key] = entry

        if entry is None:
            if len(self._buckets) >= self._max_keys:
                self._sweep_expired(now)
                while len(self._buckets) >= self._max_keys:
                    oldest = next(iter(self._buckets))
                    self._buckets.pop(oldest, None)
            entry = {"count": 0.0, "reset_at": now + self._window_ms}
            self._buckets[key] = entry

        allowed = int(entry["count"]) + safe_cost <= self._max
        if allowed:
            entry["count"] = float(int(entry["count"]) + safe_cost)

        remaining = max(0, self._max - int(entry["count"]))
        retry_after = 0 if allowed else max(1, math.ceil((entry["reset_at"] - now) / 1000.0))
        headers: dict[str, str] = {
            "X-RateLimit-Limit": str(self._max),
            "X-RateLimit-Remaining": str(remaining),
            "X-RateLimit-Reset": str(math.ceil(entry["reset_at"] / 1000.0)),
        }
        if not allowed:
            headers["Retry-After"] = str(retry_after)

        envelope = (
            ok_envelope(
                self._tool,
                "Rate limit check passed",
                {"key": key, "remaining": remaining, "limit": self._max},
            )
            if allowed
            else error_envelope(
                "RATE_LIMITED",
                f"Rate limit exceeded; retry after {retry_after}s",
                {"key": key, "limit": self._max, "retry_after_seconds": retry_after},
                self._tool,
            )
        )
        return {
            "allowed": allowed,
            "limit": self._max,
            "remaining": remaining,
            "reset_ms": entry["reset_at"],
            "retry_after_seconds": retry_after,
            "headers": headers,
            "envelope": envelope,
        }

    def refund(
        self,
        raw_key: str = "anonymous",
        cost: int = 1,
        expected_reset_ms: float | None = None,
    ) -> dict[str, Any]:
        key = _normalize_bucket_key(raw_key)
        safe_cost = _sanitize_positive_int(cost, 1, 1)
        now = self._safe_now()
        entry = self._buckets.get(key)
        if entry is None or now >= entry["reset_at"]:
            return {
                "refunded": False,
                "key": key,
                "limit": self._max,
                "remaining": self._max,
                "reset_ms": entry["reset_at"] if entry is not None else 0.0,
            }
        if expected_reset_ms is not None and entry["reset_at"] != expected_reset_ms:
            return {
                "refunded": False,
                "key": key,
                "limit": self._max,
                "remaining": max(0, self._max - int(entry["count"])),
                "reset_ms": entry["reset_at"],
            }
        if int(entry["count"]) <= 0:
            return {
                "refunded": False,
                "key": key,
                "limit": self._max,
                "remaining": self._max,
                "reset_ms": entry["reset_at"],
            }
        entry["count"] = float(max(0, int(entry["count"]) - safe_cost))
        return {
            "refunded": True,
            "key": key,
            "limit": self._max,
            "remaining": max(0, self._max - int(entry["count"])),
            "reset_ms": entry["reset_at"],
        }

    def reset(self, raw_key: str) -> bool:
        return self._buckets.pop(_normalize_bucket_key(raw_key), None) is not None

    def clear(self) -> None:
        self._buckets.clear()

    def size(self) -> int:
        return len(self._buckets)


def create_rate_limiter(
    *,
    max_requests: int = 60,
    window_ms: int = 60_000,
    max_keys: int = 10_000,
    now_fn: Callable[[], float] | None = None,
    tool: str = "security.rateLimit",
) -> RateLimiter:
    """Factory creating a bounded `RateLimiter` with safe same-window `refund()`."""
    return RateLimiter(
        max_requests=max_requests,
        window_ms=window_ms,
        max_keys=max_keys,
        now_fn=now_fn,
        tool=tool,
    )


class TieredRateLimiter:
    """Multi-bucket rate limiter isolating downloads and refunding 4xx only on configured mutation tiers."""

    def __init__(
        self,
        *,
        window_ms: int = 60_000,
        now_fn: Callable[[], float] | None = None,
        tiers: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        default_window = _sanitize_positive_int(window_ms, 60_000, 100)
        clock = now_fn if callable(now_fn) else (lambda: time.time() * 1000.0)
        raw_tiers: Mapping[str, Mapping[str, Any]] = (
            tiers
            if isinstance(tiers, Mapping)
            else {
                "general": {"max_requests": 60, "window_ms": default_window, "parent": None, "refund_on_client_error": False},
                "create": {"max_requests": 10, "window_ms": default_window, "parent": "general", "refund_on_client_error": True},
                "download": {"max_requests": 120, "window_ms": default_window, "parent": None, "refund_on_client_error": False},
            }
        )
        self._tiers: dict[str, dict[str, Any]] = {}
        for name, cfg in raw_tiers.items():
            tcfg = cfg if isinstance(cfg, Mapping) else {}
            raw_max = tcfg.get("max_requests")
            if raw_max is None:
                raw_max = tcfg.get("max")
            if raw_max is None:
                raw_max = 60
            raw_win = tcfg.get("window_ms")
            if raw_win is None:
                raw_win = tcfg.get("windowMs", default_window)
            raw_keys = tcfg.get("max_keys")
            if raw_keys is None:
                raw_keys = tcfg.get("maxKeys", 10_000)
            limiter = create_rate_limiter(
                max_requests=raw_max,
                window_ms=raw_win,
                max_keys=raw_keys,
                now_fn=clock,
                tool=str(tcfg.get("tool") or f"security.rateLimit.{name}"),
            )
            parent = tcfg.get("parent")
            raw_refund = tcfg.get("refund_on_client_error")
            if raw_refund is None:
                raw_refund = tcfg.get("refundOnClientError")
            self._tiers[name] = {
                "name": name,
                "limiter": limiter,
                "parent": parent.strip() if isinstance(parent, str) and parent.strip() else None,
                "refund_on_client_error": raw_refund is True,
            }

        # Fail closed at construction if any tier references a missing or cyclic parent
        for name in list(self._tiers.keys()):
            self._resolve_chain(name)

    @property
    def tiers(self) -> list[str]:
        return list(self._tiers.keys())

    def get_tier(self, tier_name: str) -> RateLimiter | None:
        node = self._tiers.get(tier_name)
        return node["limiter"] if node is not None else None

    def clear(self) -> None:
        for node in self._tiers.values():
            node["limiter"].clear()

    def _resolve_chain(self, tier_name: str) -> list[dict[str, Any]]:
        if tier_name not in self._tiers:
            raise ValueError(f'Unknown rate-limit tier: "{tier_name}"')
        chain: list[dict[str, Any]] = []
        visited: set[str] = set()
        curr: dict[str, Any] | None = self._tiers[tier_name]
        while curr is not None:
            if curr["name"] in visited:
                raise ValueError(f'Cyclic rate-limit tier parent chain at "{curr["name"]}"')
            visited.add(curr["name"])
            chain.insert(0, curr)
            parent_name = curr["parent"]
            if parent_name:
                if parent_name not in self._tiers:
                    raise ValueError(f'Unknown parent rate-limit tier: "{parent_name}"')
                curr = self._tiers[parent_name]
            else:
                curr = None
        return chain

    def consume(self, tier_name: str, raw_key: str = "anonymous", cost: int = 1) -> dict[str, Any]:
        chain = self._resolve_chain(tier_name)
        consumed: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for node in chain:
            res = node["limiter"].consume(raw_key, cost)
            if not res["allowed"]:
                for prev_node, prev_res in consumed:
                    prev_node["limiter"].refund(raw_key, cost, prev_res["reset_ms"])
                return {
                    **res,
                    "tier": tier_name,
                    "binding_tier": node["name"],
                    "refund_client_error": lambda _status_code=400: {"refunded_tiers": []},
                }
            consumed.append((node, res))

        leaf_node, leaf_res = consumed[-1]
        refunded_flag = False

        def refund_client_error(status_code: int = 400) -> dict[str, list[str]]:
            nonlocal refunded_flag
            if refunded_flag:
                return {"refunded_tiers": []}
            if not isinstance(status_code, int) or isinstance(status_code, bool) or status_code < 400 or status_code >= 500 or status_code == 429:
                return {"refunded_tiers": []}
            refunded_flag = True
            refunded_tiers: list[str] = []
            for entry_node, entry_res in consumed:
                if entry_node["refund_on_client_error"]:
                    r = entry_node["limiter"].refund(raw_key, cost, entry_res["reset_ms"])
                    if r["refunded"]:
                        refunded_tiers.append(entry_node["name"])
            return {"refunded_tiers": refunded_tiers}

        return {
            **leaf_res,
            "tier": tier_name,
            "binding_tier": leaf_node["name"],
            "refund_client_error": refund_client_error,
        }


def create_tiered_rate_limiter(
    *,
    window_ms: int = 60_000,
    now_fn: Callable[[], float] | None = None,
    tiers: Mapping[str, Mapping[str, Any]] | None = None,
) -> TieredRateLimiter:
    """Factory creating a `TieredRateLimiter`."""
    return TieredRateLimiter(window_ms=window_ms, now_fn=now_fn, tiers=tiers)
