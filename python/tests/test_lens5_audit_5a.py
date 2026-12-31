"""Regression tests for Lens 5 Batch 5A (Carbon + Astra R01 P0/P1 fixes)."""

from __future__ import annotations

import asyncio
import importlib.util
import io
import struct
import tomllib
import zipfile
import zlib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from krusch_toolkit.auth import require_subscription, safe_rate_limit
from krusch_toolkit.config import validate_url_env
from krusch_toolkit.db import _normalize_postgres_url, create_engine_from_config, init_db
from krusch_toolkit.db_async import _resolve_and_parse_url, async_session_scope
from krusch_toolkit.fastapi_app import create_fastapi_app
from krusch_toolkit.http_client import (
    HttpCircuitBreaker,
    _apply_redirect_transition,
    _collect_async_chunks,
    _collect_sync_chunks,
    _extract_send_fn_async_response,
    _extract_send_fn_sync_response,
    async_request_json,
    request_json,
)
from krusch_toolkit.mcp import create_pack_aware_mcp_registry
from krusch_toolkit.pg import execute_read_only_sql
from krusch_toolkit.schema import validate_json_schema
from krusch_toolkit.security import build_model_attribution_headers, with_model_request_context
from krusch_toolkit.upload import inspect_safe_zip_archive, read_bounded_upload
from krusch_toolkit.yaml_loader import load_safe_yaml_pack, parse_safe_yaml


# ── 1. pyproject.toml, db.py & db_async.py ──────────────────────────────────


def test_pyproject_declares_swarm_extra_and_keeps_version() -> None:
    pyproject_path = Path(__file__).resolve().parent.parent / "pyproject.toml"
    data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
    assert data["project"]["version"] == "1.6.0"
    swarm_extra = " ".join(data["project"]["optional-dependencies"]["swarm"]).lower()
    for pkg in ("openai", "networkx", "numpy"):
        assert pkg in swarm_extra


def test_db_normalizes_postgres_url_and_encodes_special_credentials() -> None:
    def fake_find_spec(name: str):
        if name == "psycopg":
            return None
        if name == "psycopg2":
            return object()
        return None

    with patch.object(importlib.util, "find_spec", side_effect=fake_find_spec):
        assert _normalize_postgres_url("postgresql://u:p@localhost:5432/app") == "postgresql+psycopg2://u:p@localhost:5432/app"
        assert _normalize_postgres_url("postgres://u:p@localhost:5432/app") == "postgresql+psycopg2://u:p@localhost:5432/app"
        assert _normalize_postgres_url("postgresql+asyncpg://u:p@localhost:5432/app") == "postgresql+asyncpg://u:p@localhost:5432/app"

        resolved_url, *_ = _resolve_and_parse_url(
            "postgresql://u:p@localhost:5432/app", env_var="DATABASE_URL", safe_tool="test"
        )
        assert resolved_url.startswith("postgresql+psycopg2://")

        explicit_url, *_ = _resolve_and_parse_url(
            "postgresql+asyncpg://u:p@localhost:5432/app", env_var="DATABASE_URL", safe_tool="test"
        )
        assert explicit_url.startswith("postgresql+asyncpg://")

        fake_engine = object()
        with patch("krusch_toolkit.db.create_engine", return_value=fake_engine) as spy:
            eng = create_engine_from_config(
                {
                    "host": "db.example.test",
                    "port": 5432,
                    "name": "app/db?x=1",
                    "user": "usr:1",
                    "password": "p@ss:w/rd?a#b%20",
                }
            )
            assert eng is fake_engine
            url_arg = spy.call_args.args[0]
            assert url_arg.drivername == "postgresql+psycopg2"
            assert url_arg.username == "usr:1"
            assert url_arg.password == "p@ss:w/rd?a#b%20"
            assert url_arg.database == "app/db?x=1"

        with patch("krusch_toolkit.db.create_engine", return_value=fake_engine) as spy2:
            init_db("postgres://u:p@db.example.test:5432/app")
            assert spy2.call_args.args[0].startswith("postgresql+psycopg2://")


def test_async_session_scope_awaits_rollback_before_close_on_cancel() -> None:
    events: list[str] = []

    class SlowRollbackSession:
        async def commit(self) -> None:
            events.append("commit")

        async def rollback(self) -> None:
            events.append("rollback_start")
            await asyncio.sleep(0.03)
            events.append("rollback_end")

        async def close(self) -> None:
            events.append("close")

    async def runner() -> None:
        started = asyncio.Event()

        async def work() -> None:
            async with async_session_scope(lambda: SlowRollbackSession()):
                started.set()
                await asyncio.sleep(10)

        task = asyncio.create_task(work())
        await started.wait()
        task.cancel()
        await asyncio.sleep(0.005)
        # Cancel again while rollback is in flight
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(runner())
    assert events == ["rollback_start", "rollback_end", "close"]


# ── 2. auth.py ──────────────────────────────────────────────────────────────


def test_auth_require_subscription_fail_closed_hierarchy() -> None:
    from flask import Flask
    from flask_login import LoginManager, UserMixin, login_user

    app = Flask(__name__)
    app.secret_key = "test-secret"
    lm = LoginManager()
    lm.init_app(app)

    users: dict[str, UserMixin] = {}

    class DummyUser(UserMixin):
        def __init__(self, uid: str, tier: str | None) -> None:
            self.id = uid
            self.subscription_tier = tier

    @lm.user_loader
    def load_user(uid: str):
        return users.get(uid)

    @app.route("/login/<uid>")
    def do_login(uid: str):
        login_user(users[uid])
        return "ok"

    @app.route("/pro")
    @require_subscription("professional")
    def pro_route():
        return {"ok": True}, 200

    for uid, tier in [
        ("u_free", "free"),
        ("u_trial", "trial"),
        ("u_basic", "basic"),
        ("u_unknown", "mystery_tier"),
        ("u_pro", "pro"),
        ("u_professional", "professional"),
        ("u_enterprise", "enterprise"),
    ]:
        users[uid] = DummyUser(uid, tier)

    client = app.test_client()
    for uid in ("u_free", "u_trial", "u_basic", "u_unknown"):
        client.get(f"/login/{uid}")
        resp = client.get("/pro")
        assert resp.status_code == 403, f"expected 403 for {uid}"

    for uid in ("u_pro", "u_professional", "u_enterprise"):
        client.get(f"/login/{uid}")
        resp = client.get("/pro")
        assert resp.status_code == 200, f"expected 200 for {uid}"


def test_auth_safe_rate_limit_handles_set_extension_and_explicit_limiter() -> None:
    from flask import Flask

    app = Flask(__name__)
    calls: list[str] = []

    class FakeLimiter:
        def limit(self, spec: str):
            def wrap(fn):
                calls.append(spec)
                return fn
            return wrap

    limiter = FakeLimiter()
    app.extensions["limiter"] = {limiter}

    with app.app_context():
        @safe_rate_limit("10 per minute")
        def endpoint_a():
            return "a"

        assert endpoint_a() == "a"

    @safe_rate_limit("5 per minute", limiter=limiter)
    def endpoint_b():
        return "b"

    assert endpoint_b() == "b"
    assert calls == ["10 per minute", "5 per minute"]


# ── 3. security.py ──────────────────────────────────────────────────────────


def test_security_nested_attribution_normalizes_alias_keys() -> None:
    with with_model_request_context({"scope_id": "groupA", "session_id": "s1", "actor_id": "a1"}):
        with with_model_request_context({"scopeId": "groupB", "sessionId": "s2", "actorId": "a2"}):
            headers = build_model_attribution_headers(secret="hmac-secret")
            assert headers["x-scope-id"] == "groupB"
            assert headers["x-session-id"] == "s2"
            h_inner_actor = headers["x-actor-hash"]
        outer_headers = build_model_attribution_headers(secret="hmac-secret")
        assert outer_headers["x-scope-id"] == "groupA"
        assert outer_headers["x-session-id"] == "s1"
        assert outer_headers["x-actor-hash"] != h_inner_actor


# ── 4. pg.py ────────────────────────────────────────────────────────────────


def test_pg_execute_read_only_sql_rejects_duplicate_column_names() -> None:
    class FakeCursor:
        description = [("id",), ("id",)]

        def execute(self, *_args, **_kwargs) -> None:
            return None

        def fetchall(self):
            return [(5, 7)]

        def close(self) -> None:
            return None

    class FakeConn:
        def cursor(self):
            return FakeCursor()

        def rollback(self) -> None:
            return None

    with pytest.raises(ValueError, match="Duplicate column names"):
        execute_read_only_sql(FakeConn(), "SELECT 5 AS id, 7 AS id", enforce_pg_session=False)


# ── 5. upload.py ────────────────────────────────────────────────────────────


def _build_raw_zip(
    *,
    name_bytes: bytes,
    gp_flag: int = 0,
    extra_cd: bytes = b"",
    extra_lfh: bytes = b"",
    comp_size: int = 4,
    uncomp_size: int = 4,
    lfh_comp_size: int | None = None,
    lfh_uncomp_size: int | None = None,
) -> bytes:
    lc = comp_size if lfh_comp_size is None else lfh_comp_size
    lu = uncomp_size if lfh_uncomp_size is None else lfh_uncomp_size
    lfh = (
        struct.pack(
            "<IHHHHHIIIHH",
            0x04034B50,
            20,
            gp_flag,
            0,
            0,
            0,
            0,
            lc,
            lu,
            len(name_bytes),
            len(extra_lfh),
        )
        + name_bytes
        + extra_lfh
        + (b"x" * comp_size)
    )
    cd = (
        struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50,
            (3 << 8) | 20,
            20,
            gp_flag,
            0,
            0,
            0,
            0,
            comp_size,
            uncomp_size,
            len(name_bytes),
            len(extra_cd),
            0,
            0,
            0,
            0o100644 << 16,
            0,
        )
        + name_bytes
        + extra_cd
    )
    eocd = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 1, 1, len(cd), len(lfh), 0)
    return lfh + cd + eocd


def test_upload_zip_cp437_infozip_and_force_zip64() -> None:
    cp437_name = "café.txt".encode("cp437")
    cp437_zip = _build_raw_zip(name_bytes=cp437_name, gp_flag=0)
    res_cp = inspect_safe_zip_archive(cp437_zip)
    assert res_cp["ok"] is True
    assert res_cp["data"]["entries"][0]["name"] == "café.txt"

    # Info-ZIP Unicode Path (0x7075) with matching CRC32 overrides ASCII fallback
    ascii_name = b"cafe.txt"
    uni_bytes = "café.txt".encode("utf-8")
    up_extra = struct.pack("<HHBI", 0x7075, 5 + len(uni_bytes), 1, zlib.crc32(ascii_name) & 0xFFFFFFFF) + uni_bytes
    res_up = inspect_safe_zip_archive(_build_raw_zip(name_bytes=ascii_name, gp_flag=0, extra_cd=up_extra))
    assert res_up["ok"] is True
    assert res_up["data"]["entries"][0]["name"] == "café.txt"

    # Small valid archive created with force_zip64=True
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", allowZip64=True) as zf:
        with zf.open("small.txt", "w", force_zip64=True) as member:
            member.write(b"hello world")
    res_z64 = inspect_safe_zip_archive(buf.getvalue())
    assert res_z64["ok"] is True
    assert res_z64["data"]["entries"][0]["name"] == "small.txt"


def test_upload_read_bounded_noncontiguous_memoryview() -> None:
    mv = memoryview(b"a1b2c3d4")[::2]
    assert not mv.c_contiguous
    res = asyncio.run(read_bounded_upload(mv, filename="test.txt", max_bytes=16))
    assert res["ok"] is True
    assert res["data"]["data"] == b"abcd"

    # Multi-byte element memoryview uses .nbytes (8 bytes > max_bytes=5)
    mv_wide = memoryview(b"12345678").cast("H")
    assert len(mv_wide) == 4
    assert mv_wide.nbytes == 8
    too_big = asyncio.run(read_bounded_upload(mv_wide, filename="wide.bin", max_bytes=5))
    assert too_big["ok"] is False
    assert too_big["error"]["code"] == "UPLOAD_TOO_LARGE"


# ── 6. schema.py & config.py ────────────────────────────────────────────────


def test_schema_combinators_null_pattern_multiple_of_min_max_props_and_url_port() -> None:
    # root 'a' + oneOf 'b' preserves both and strips unknown 'extra'
    combo_schema = {
        "type": "object",
        "properties": {"a": {"type": "integer"}},
        "oneOf": [
            {"type": "object", "properties": {"b": {"type": "integer"}}, "required": ["b"]},
            {"type": "object", "properties": {"c": {"type": "string"}}, "required": ["c"]},
        ],
    }
    res_combo = validate_json_schema(combo_schema, {"a": 1, "b": 2, "extra": 99}, strip_unknown=True)
    assert res_combo["ok"] is True
    assert res_combo["data"] == {"a": 1, "b": 2}

    # allOf merges defaults and preserves keys
    all_of_schema = {
        "type": "object",
        "properties": {"a": {"type": "integer"}},
        "allOf": [{"type": "object", "properties": {"b": {"type": "integer", "default": 2}}}],
    }
    res_all = validate_json_schema(all_of_schema, {"a": 1, "extra": 3}, strip_unknown=True)
    assert res_all["ok"] is True
    assert res_all["data"] == {"a": 1, "b": 2}

    # explicit None preserved for {"type": "null"}
    res_null = validate_json_schema({"type": "null"}, None)
    assert res_null["ok"] is True
    assert res_null["data"] is None

    # pattern & multipleOf
    assert validate_json_schema({"type": "string", "pattern": r"^[a-z]+$"}, "abc")["ok"] is True
    bad_pat = validate_json_schema({"type": "string", "pattern": r"^[a-z]+$"}, "123")
    assert bad_pat["ok"] is False
    assert bad_pat["error"]["details"]["issues"][0]["code"] == "PATTERN_MISMATCH"

    assert validate_json_schema({"type": "number", "multipleOf": 0.1}, 0.3)["ok"] is True
    bad_mult = validate_json_schema({"type": "number", "multipleOf": 0.5}, 1.2)
    assert bad_mult["ok"] is False
    assert bad_mult["error"]["details"]["issues"][0]["code"] == "MULTIPLE_OF"

    # minProperties / maxProperties checked AFTER defaults
    min_default_schema = {
        "type": "object",
        "properties": {"k": {"type": "string", "default": "v"}},
        "minProperties": 1,
    }
    assert validate_json_schema(min_default_schema, {})["ok"] is True

    max_default_schema = {
        "type": "object",
        "properties": {"k": {"type": "string", "default": "v"}, "x": {"type": "string"}},
        "maxProperties": 1,
    }
    assert validate_json_schema(max_default_schema, {"x": "1"})["ok"] is False

    # URL port validation in schema.py and config.py
    assert validate_json_schema({"type": "string", "format": "url"}, "https://example.com:443/ok")["ok"] is True
    assert validate_json_schema({"type": "string", "format": "url"}, "https://example.com:99999")["ok"] is False
    assert validate_json_schema({"type": "string", "format": "url"}, "https://example.com:abc")["ok"] is False
    assert validate_json_schema({"type": "string", "format": "url"}, "https://example.com:0")["ok"] is False

    with pytest.raises(ValueError, match="port"):
        with patch.dict("os.environ", {"TEST_URL": "https://example.com:99999"}):
            validate_url_env("TEST_URL", "https://example.com")
    with pytest.raises(ValueError, match="port"):
        with patch.dict("os.environ", {"TEST_URL": "https://example.com:abc"}):
            validate_url_env("TEST_URL", "https://example.com")


# ── 7. yaml_loader.py ───────────────────────────────────────────────────────


def test_yaml_loader_catches_reader_error_and_rechecks_required_keys() -> None:
    res = parse_safe_yaml("a: \u0081")
    assert res["ok"] is False
    assert res["error"]["code"] == "YAML_PARSE_ERROR"

    pack_res = load_safe_yaml_pack(
        "name: demo\nkeep: 1\n",
        required_keys=("name", "keep"),
        schema={"type": "object", "properties": {"keep": {"type": "integer"}}},
    )
    assert pack_res["ok"] is False
    assert pack_res["error"]["code"] == "YAML_MISSING_REQUIRED_KEYS"
    assert pack_res["error"]["details"]["missing_keys"] == ["name"]


# ── 8. fastapi_app.py ───────────────────────────────────────────────────────


def test_fastapi_app_forwards_custom_lifespan_state() -> None:
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def custom_lifespan(_app: FastAPI):
        yield {"greeting": "hello-state"}

    app = create_fastapi_app(title="StateTest", lifespan=custom_lifespan)

    @app.get("/state")
    async def get_state(request: Request):
        return {"greeting": request.state.greeting}

    with TestClient(app) as client:
        resp = client.get("/state")
        assert resp.status_code == 200
        assert resp.json() == {"greeting": "hello-state"}


# ── 9. http_client.py ───────────────────────────────────────────────────────


def test_http_client_breaker_client_init_oserror_oversized_503_head_303_and_memoryview() -> None:
    # HEAD + 303 preserves HEAD
    next_method, _, next_body = _apply_redirect_transition(
        status=303,
        current_method="HEAD",
        current_headers={"content-type": "application/json"},
        current_body_bytes=b"{}",
        prev_origin=("https", "example.com", 443),
        next_origin=("https", "example.com", 443),
    )
    assert next_method == "HEAD"
    assert next_body is None

    # memoryview uses .nbytes
    mv_wide = memoryview(b"12345678").cast("H")
    assert len(mv_wide) == 4 and mv_wide.nbytes == 8
    with pytest.raises(Exception, match="maximum size"):
        _collect_sync_chunks([mv_wide], 5)
    with pytest.raises(Exception, match="maximum size"):
        asyncio.run(_collect_async_chunks(_async_iter([mv_wide]), 5))
    with pytest.raises(Exception, match="maximum size"):
        _extract_send_fn_sync_response({"status": 200, "body": mv_wide}, "GET", 5)
    with pytest.raises(Exception, match="maximum size"):
        asyncio.run(_extract_send_fn_async_response({"status": 200, "body": mv_wide}, "GET", 5))

    # Oversized 503 does NOT close a half-open breaker as success
    now = [100.0]
    breaker = HttpCircuitBreaker(failure_threshold=1, cooldown_seconds=1.0, clock_fn=lambda: now[0])
    host_key = "https://example.com:443"
    breaker.record_failure(host_key, "initial")
    now[0] += 2.0  # past cooldown -> HALF_OPEN on next can_attempt

    res_503 = request_json(
        "https://example.com/data",
        max_response_bytes=4,
        max_retries=0,
        breaker=breaker,
        lookup_fn=lambda _h: ["93.184.216.34"],
        send_fn=lambda *_a: {"status": 503, "body": b"0123456789"},
    )
    assert res_503["ok"] is False
    assert res_503["error"]["code"] == "HTTP_RESPONSE_TOO_LARGE"
    assert res_503["error"]["details"]["status"] == 503
    assert breaker.get_state(host_key)["state"] == "OPEN"

    # Async oversized 503
    now[0] += 2.0
    res_503_async = asyncio.run(
        async_request_json(
            "https://example.com/data",
            max_response_bytes=4,
            max_retries=0,
            breaker=breaker,
            lookup_fn=lambda _h: ["93.184.216.34"],
            send_fn=lambda *_a: {"status": 503, "body": b"0123456789"},
        )
    )
    assert res_503_async["ok"] is False
    assert res_503_async["error"]["details"]["status"] == 503
    assert breaker.get_state(host_key)["state"] == "OPEN"

    # OSError during httpx.Client / AsyncClient init returns error envelope and releases half-open probe
    fake_httpx = SimpleNamespace(
        Client=MagicMock(side_effect=OSError("no cert store")),
        AsyncClient=MagicMock(side_effect=OSError("no cert store")),
    )
    now[0] += 2.0
    with patch("krusch_toolkit.http_client._load_httpx", return_value=fake_httpx):
        res_os = request_json(
            "https://example.com/data",
            max_retries=0,
            breaker=breaker,
            lookup_fn=lambda _h: ["93.184.216.34"],
        )
    assert res_os["ok"] is False
    assert res_os["error"]["code"] == "HTTP_NETWORK_ERROR"
    assert breaker.can_attempt(host_key)["allowed"] is True
    breaker.release_probe(host_key)

    with patch("krusch_toolkit.http_client._load_httpx", return_value=fake_httpx):
        res_os_async = asyncio.run(
            async_request_json(
                "https://example.com/data",
                max_retries=0,
                breaker=breaker,
                lookup_fn=lambda _h: ["93.184.216.34"],
            )
        )
    assert res_os_async["ok"] is False
    assert res_os_async["error"]["code"] == "HTTP_NETWORK_ERROR"
    assert breaker.can_attempt(host_key)["allowed"] is True


async def _async_iter(items):
    for item in items:
        yield item


# ── 10. mcp.py ──────────────────────────────────────────────────────────────


def test_mcp_registry_returns_defensive_deep_copies() -> None:
    registry = create_pack_aware_mcp_registry(
        core_tools=[
            {
                "name": "ping",
                "description": "Ping tool",
                "inputSchema": {"type": "object", "properties": {"target": {"type": "string"}}},
            }
        ],
        packs=[
            {
                "slug": "extra",
                "aliases": ["ex"],
                "tools": [
                    {
                        "name": "extra_op",
                        "description": "Extra op",
                        "inputSchema": {"type": "object", "properties": {"x": {"type": "integer"}}},
                    }
                ],
            }
        ],
    )
    registry.enable_pack("extra")

    p = registry.resolve_pack("extra")
    assert p is not None
    p["tools"][0]["description"] = "MUTATED"
    assert registry.resolve_pack("extra")["tools"][0]["description"] == "Extra op"

    tools = registry.list_tools()
    tools[0]["inputSchema"]["properties"]["target"]["type"] = "MUTATED"
    assert registry.list_tools()[0]["inputSchema"]["properties"]["target"]["type"] == "string"

    tdef = registry.get_tool_definition("ping")
    assert tdef is not None
    tdef["description"] = "MUTATED"
    assert registry.get_tool_definition("ping")["description"] == "Ping tool"

    ext_def = registry.get_tool_definition("extra_op")
    assert ext_def is not None
    ext_def["inputSchema"]["properties"]["x"]["type"] = "MUTATED"
    assert registry.get_tool_definition("extra_op")["inputSchema"]["properties"]["x"]["type"] == "integer"


# ── 11. R02 Regression Tests (Batch 5A: db_async.py, schema.py) ─────────────


def test_async_session_scope_reraises_cancel_during_normal_close() -> None:
    events: list[str] = []

    class SlowCloseSession:
        async def commit(self) -> None:
            events.append("commit")

        async def rollback(self) -> None:
            events.append("rollback")

        async def close(self) -> None:
            events.append("close_start")
            await asyncio.sleep(0.03)
            events.append("close_end")

    async def runner() -> None:
        closing = asyncio.Event()

        class NotifyingSlowCloseSession(SlowCloseSession):
            async def close(self) -> None:
                events.append("close_start")
                closing.set()
                await asyncio.sleep(0.03)
                events.append("close_end")

        async def work() -> None:
            async with async_session_scope(lambda: NotifyingSlowCloseSession()):
                pass

        task = asyncio.create_task(work())
        await closing.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(runner())
    assert events == ["commit", "close_start", "close_end"]


def test_schema_r02_nested_combinators_additional_props_cardinality_and_large_multiple_of() -> None:
    # P0 #2: nested object declarations across allOf branches merge recursively before stripping unknown keys
    nested_all_of = {
        "type": "object",
        "allOf": [
            {
                "type": "object",
                "properties": {
                    "cfg": {"type": "object", "properties": {"a": {"type": "integer"}}}
                },
            },
            {
                "type": "object",
                "properties": {
                    "cfg": {"type": "object", "properties": {"b": {"type": "integer"}}}
                },
            },
        ],
    }
    res_nested = validate_json_schema(
        nested_all_of,
        {"cfg": {"a": 1, "b": 2, "extra": 99}, "outer_extra": 1},
        strip_unknown=True,
    )
    assert res_nested["ok"] is True
    assert res_nested["data"] == {"cfg": {"a": 1, "b": 2}}

    # Also root property + allOf branch on same nested object
    root_plus_all_of = {
        "type": "object",
        "properties": {
            "cfg": {"type": "object", "properties": {"a": {"type": "integer"}}}
        },
        "allOf": [
            {
                "type": "object",
                "properties": {
                    "cfg": {"type": "object", "properties": {"b": {"type": "integer"}}}
                },
            }
        ],
    }
    res_root_nested = validate_json_schema(
        root_plus_all_of,
        {"cfg": {"a": 1, "b": 2, "extra": 99}},
        strip_unknown=True,
    )
    assert res_root_nested["ok"] is True
    assert res_root_nested["data"] == {"cfg": {"a": 1, "b": 2}}

    # P0 #3: schema-valued additionalProperties preserves validated keys & coerced values through combinators
    add_props_all_of = {
        "type": "object",
        "allOf": [{"type": "object", "additionalProperties": {"type": "integer"}}],
    }
    res_add = validate_json_schema(
        add_props_all_of,
        {"a": "1", "b": "2"},
        coerce=True,
        strip_unknown=True,
    )
    assert res_add["ok"] is True
    assert res_add["data"] == {"a": 1, "b": 2}

    add_props_any_of = {
        "type": "object",
        "anyOf": [{"type": "object", "additionalProperties": {"type": "integer"}}],
    }
    res_add_any = validate_json_schema(
        add_props_any_of,
        {"a": "1", "b": "2"},
        coerce=True,
        strip_unknown=True,
    )
    assert res_add_any["ok"] is True
    assert res_add_any["data"] == {"a": 1, "b": 2}

    # P1 #5: minProperties/maxProperties inside combinator branch ignore outer preserved keys
    min_branch_schema = {
        "type": "object",
        "properties": {"extra": {"type": "integer"}},
        "anyOf": [
            {
                "type": "object",
                "properties": {"x": {"type": "integer"}},
                "minProperties": 2,
            }
        ],
    }
    res_min_branch = validate_json_schema(min_branch_schema, {"x": 1, "extra": 2}, strip_unknown=True)
    assert res_min_branch["ok"] is False

    max_branch_schema = {
        "type": "object",
        "properties": {"extra": {"type": "integer"}},
        "anyOf": [
            {
                "type": "object",
                "properties": {"x": {"type": "integer"}},
                "maxProperties": 1,
            }
        ],
    }
    res_max_branch = validate_json_schema(max_branch_schema, {"x": 1, "extra": 2}, strip_unknown=True)
    assert res_max_branch["ok"] is True
    assert res_max_branch["data"] == {"x": 1, "extra": 2}

    # P1 #6: large integer multipleOf does not hit default 28-digit Decimal DivisionImpossible
    big_ok = validate_json_schema({"type": "integer", "multipleOf": 1}, 10**30)
    assert big_ok["ok"] is True
    assert big_ok["data"] == 10**30

    big_even_ok = validate_json_schema({"type": "number", "multipleOf": 2.0}, 10**30)
    assert big_even_ok["ok"] is True

    big_odd_bad = validate_json_schema({"type": "number", "multipleOf": 2.0}, (10**30) + 1)
    assert big_odd_bad["ok"] is False
    assert big_odd_bad["error"]["details"]["issues"][0]["code"] == "MULTIPLE_OF"

    big_half_ok = validate_json_schema({"type": "number", "multipleOf": 0.5}, 10**30)
    assert big_half_ok["ok"] is True

    assert validate_json_schema({"type": "number", "multipleOf": 0.1}, 0.3)["ok"] is True
    assert validate_json_schema({"type": "number", "multipleOf": 0.5}, 1.2)["ok"] is False


def test_async_session_scope_cancel_not_masked_by_close_failure() -> None:
    events: list[str] = []

    async def runner() -> None:
        closing = asyncio.Event()

        class FailingSlowCloseSession:
            async def commit(self) -> None:
                events.append("commit")

            async def rollback(self) -> None:
                events.append("rollback")

            async def close(self) -> None:
                events.append("close_start")
                closing.set()
                await asyncio.sleep(0.03)
                events.append("close_raise")
                raise RuntimeError("close failed")

        async def work() -> None:
            async with async_session_scope(lambda: FailingSlowCloseSession()):
                pass

        task = asyncio.create_task(work())
        await closing.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError) as exc_info:
            await task
        assert task.cancelled() is True
        assert isinstance(exc_info.value.__cause__, RuntimeError)
        assert str(exc_info.value.__cause__) == "close failed"

    asyncio.run(runner())
    assert events == ["commit", "close_start", "close_raise"]


def test_schema_r03_array_mixed_additional_props_combinators_and_scalar_coercion() -> None:
    # Astra P0 #1: array-valued additionalProperties across allOf preserve fields in both orders
    arr_a = {
        "additionalProperties": {
            "type": "array",
            "items": {"type": "object", "properties": {"a": {"type": "integer"}}},
        }
    }
    arr_b = {
        "additionalProperties": {
            "type": "array",
            "items": {"type": "object", "properties": {"b": {"type": "integer"}}},
        }
    }
    for branches in ([arr_a, arr_b], [arr_b, arr_a]):
        res = validate_json_schema(
            {"type": "object", "allOf": branches},
            {"cfg": [{"a": 1, "b": 2, "extra": 99}]},
            strip_unknown=True,
        )
        assert res["ok"] is True
        assert res["data"] == {"cfg": [{"a": 1, "b": 2}]}

    # Astra P0 #2: mixed declared properties and schema-valued additionalProperties in both orders
    decl_a = {
        "properties": {"cfg": {"type": "object", "properties": {"a": {"type": "integer"}}}}
    }
    add_b = {
        "additionalProperties": {"type": "object", "properties": {"b": {"type": "integer"}}}
    }
    for branches in ([decl_a, add_b], [add_b, decl_a]):
        res = validate_json_schema(
            {"type": "object", "allOf": branches},
            {"cfg": {"a": 1, "b": 2, "extra": 99}},
            strip_unknown=True,
        )
        assert res["ok"] is True
        assert res["data"] == {"cfg": {"a": 1, "b": 2}}

    # Carbon P1 #1: outer properties.extra + combinator (allOf / anyOf / oneOf) additionalProperties
    for combinator in ("allOf", "anyOf", "oneOf"):
        schema = {
            "type": "object",
            "properties": {
                "extra": {
                    "type": "object",
                    "properties": {"y": {"type": "integer"}},
                    "required": ["y"],
                }
            },
            combinator: [
                {
                    "type": "object",
                    "additionalProperties": {
                        "type": "object",
                        "properties": {"x": {"type": "string"}},
                        "required": ["x"],
                    },
                }
            ],
        }
        res = validate_json_schema(schema, {"extra": {"x": "a", "y": 2}}, strip_unknown=True)
        assert res["ok"] is True, f"failed for combinator={combinator}: {res}"
        assert res["data"] == {"extra": {"x": "a", "y": 2}}

        res_extra = validate_json_schema(
            schema,
            {"extra": {"x": "a", "y": 2, "z": 99}},
            strip_unknown=True,
        )
        assert res_extra["ok"] is True
        assert res_extra["data"] == {"extra": {"x": "a", "y": 2}}

    # Carbon P1 #2: outer additionalProperties applies to keys declared only in subschema branches
    outer_add_schema = {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {"x": {"type": "string"}},
            "required": ["x"],
        },
        "allOf": [
            {
                "type": "object",
                "properties": {
                    "extra": {
                        "type": "object",
                        "properties": {"y": {"type": "integer"}},
                        "required": ["y"],
                    }
                },
            }
        ],
    }
    res_missing_x = validate_json_schema(
        outer_add_schema,
        {"extra": {"y": 2}},
        strip_unknown=True,
    )
    assert res_missing_x["ok"] is False
    codes_paths = {(i["code"], i["path"]) for i in res_missing_x["error"]["details"]["issues"]}
    assert ("REQUIRED", "$.extra.x") in codes_paths

    outer_add_coerce_schema = {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {"x": {"type": "integer"}},
            "required": ["x"],
        },
        "allOf": [
            {
                "type": "object",
                "properties": {
                    "meta": {
                        "type": "object",
                        "properties": {"y": {"type": "string"}},
                        "required": ["y"],
                    }
                },
            }
        ],
    }
    res_coerced = validate_json_schema(
        outer_add_coerce_schema,
        {"meta": {"x": "42", "y": "ok", "drop": True}},
        coerce=True,
        strip_unknown=True,
    )
    assert res_coerced["ok"] is True
    assert res_coerced["data"] == {"meta": {"x": 42, "y": "ok"}}

    # Per-key scoping: branch additionalProperties must not apply to keys declared in the same branch
    scoped_schema = {
        "type": "object",
        "allOf": [
            {"properties": {"cfg": {"type": "object", "properties": {"a": {"type": "integer"}}}}},
            {
                "properties": {"cfg": {"type": "object", "properties": {"b": {"type": "integer"}}}},
                "additionalProperties": {"type": "string"},
            },
        ],
    }
    res_scoped = validate_json_schema(scoped_schema, {"cfg": {"a": 1, "b": 2}}, strip_unknown=True)
    assert res_scoped["ok"] is True
    assert res_scoped["data"] == {"cfg": {"a": 1, "b": 2}}

    # Astra P1 #4: unchanged additionalProperties: {} must not overwrite coerced scalar in either order
    q_int = {"properties": {"q": {"type": "integer"}}}
    add_empty = {"additionalProperties": {}}
    for branches in ([q_int, add_empty], [add_empty, q_int]):
        res_q = validate_json_schema(
            {"allOf": branches},
            {"q": "12"},
            coerce=True,
        )
        assert res_q["ok"] is True
        assert res_q["data"] == {"q": 12}
        assert type(res_q["data"]["q"]) is int

    # Coerced scalar is still validated against numeric constraints from other branches in either order
    add_min = {"additionalProperties": {"minimum": 20}}
    for branches in ([q_int, add_min], [add_min, q_int]):
        res_q_fail = validate_json_schema(
            {"allOf": branches},
            {"q": "12"},
            coerce=True,
        )
        assert res_q_fail["ok"] is False
        assert any(i["code"] == "MINIMUM" for i in res_q_fail["error"]["details"]["issues"])

    # Coercing integer vs number prefers exact int in either order
    q_num = {"additionalProperties": {"type": "number"}}
    for branches in ([q_int, q_num], [q_num, q_int]):
        res_qn = validate_json_schema({"allOf": branches}, {"q": "12"}, coerce=True)
        assert res_qn["ok"] is True
        assert res_qn["data"] == {"q": 12}
        assert type(res_qn["data"]["q"]) is int


def test_schema_r04_lens5_p1_regressions() -> None:
    # Astra P1 #1: uniqueItems enforced after composed array coercion in both branch orders
    arr_items = {"additionalProperties": {"items": {"type": "integer"}}}
    arr_unique = {"additionalProperties": {"uniqueItems": True}}
    for branches in ([arr_items, arr_unique], [arr_unique, arr_items]):
        res = validate_json_schema({"allOf": branches}, {"cfg": ["1", 1]}, coerce=True)
        assert res["ok"] is False
        codes_paths = {(i["code"], i["path"]) for i in res["error"]["details"]["issues"]}
        assert ("UNIQUE_ITEMS", "$.cfg[1]") in codes_paths

    # Also root allOf array composition after stripping unknown keys
    res_strip_dup = validate_json_schema(
        {
            "allOf": [
                {"items": {"type": "object", "properties": {"a": {"type": "integer"}}}},
                {"uniqueItems": True},
            ]
        },
        [{"a": 1, "extra": 1}, {"a": 1, "extra": 2}],
        strip_unknown=True,
    )
    assert res_strip_dup["ok"] is False
    assert any(i["code"] == "UNIQUE_ITEMS" for i in res_strip_dup["error"]["details"]["issues"])

    # Tuple coerced to array + uniqueItems in either branch order
    tup_arr = {"type": "array", "items": {"type": "integer"}}
    tup_uniq = {"uniqueItems": True}
    for branches in ([tup_arr, tup_uniq], [tup_uniq, tup_arr]):
        res_tup = validate_json_schema({"allOf": branches}, ("1", 1), coerce=True)
        assert res_tup["ok"] is False
        assert any(i["code"] == "UNIQUE_ITEMS" for i in res_tup["error"]["details"]["issues"])

    # Astra P1 #2: parent defaults do not bypass branch additionalProperties requirements
    default_req_schema = {
        "type": "object",
        "properties": {"cfg": {"default": {"y": 2}}},
        "allOf": [{"additionalProperties": {"required": ["x"]}}],
    }
    for payload in ({}, {"cfg": {"y": 2}}):
        res_def = validate_json_schema(default_req_schema, payload)
        assert res_def["ok"] is False, f"expected REQUIRED failure for payload={payload}"
        codes_paths = {(i["code"], i["path"]) for i in res_def["error"]["details"]["issues"]}
        assert ("REQUIRED", "$.cfg.x") in codes_paths

    # Sibling branch default is also checked against other branch's additionalProperties
    sibling_def_schema = {
        "type": "object",
        "allOf": [
            {"properties": {"cfg": {"default": {"y": 2}}}},
            {"additionalProperties": {"required": ["x"]}},
        ],
    }
    res_sib_def = validate_json_schema(sibling_def_schema, {})
    assert res_sib_def["ok"] is False
    assert ("REQUIRED", "$.cfg.x") in {
        (i["code"], i["path"]) for i in res_sib_def["error"]["details"]["issues"]
    }

    # Astra P1 #2 scoping: branch's own additionalProperties must NOT apply to key declared in same branch
    self_scoped_def_schema = {
        "type": "object",
        "properties": {"cfg": {"default": {"y": 2}}},
        "allOf": [
            {
                "properties": {"cfg": {"type": "object"}},
                "additionalProperties": {"required": ["x"]},
            }
        ],
    }
    res_self_scoped = validate_json_schema(self_scoped_def_schema, {})
    assert res_self_scoped["ok"] is True
    assert res_self_scoped["data"] == {"cfg": {"y": 2}}

    # Astra P1 #3: anyOf and oneOf evaluate combined coercion against parent before committing/counting
    min_20 = {"additionalProperties": {"minimum": 20}}
    unrestricted = {}
    for combinator in ("anyOf", "oneOf"):
        for branches in ([min_20, unrestricted], [unrestricted, min_20]):
            schema_comb = {
                "type": "object",
                "properties": {"q": {"type": "integer"}},
                combinator: branches,
            }
            res_comb = validate_json_schema(schema_comb, {"q": "12"}, coerce=True)
            assert res_comb["ok"] is True, f"{combinator} failed for {branches}: {res_comb}"
            assert res_comb["data"] == {"q": 12}
            assert type(res_comb["data"]["q"]) is int

    # oneOf still rejects when both branches pass combined validation
    res_one_dup = validate_json_schema(
        {
            "type": "object",
            "properties": {"q": {"type": "integer"}},
            "oneOf": [{"additionalProperties": {"minimum": 10}}, {}],
        },
        {"q": "12"},
        coerce=True,
    )
    assert res_one_dup["ok"] is False
    assert any(i["code"] == "ONE_OF_MULTIPLE_MATCHES" for i in res_one_dup["error"]["details"]["issues"])

    # Array anyOf/oneOf combined check with parent items coercion + uniqueItems
    for combinator in ("anyOf", "oneOf"):
        for branches in ([{"uniqueItems": True}, {}], [{}, {"uniqueItems": True}]):
            res_arr_comb = validate_json_schema(
                {"type": "array", "items": {"type": "integer"}, combinator: branches},
                ["1", 1],
                coerce=True,
            )
            assert res_arr_comb["ok"] is True
            assert res_arr_comb["data"] == [1, 1]

    # Astra P1 #3 also covers parent default + anyOf/oneOf additionalProperties
    for combinator in ("anyOf", "oneOf"):
        res_def_comb = validate_json_schema(
            {
                "type": "object",
                "properties": {"cfg": {"default": {"y": 2}}},
                combinator: [{"additionalProperties": {"required": ["x"]}}, {}],
            },
            {},
        )
        assert res_def_comb["ok"] is True
        assert res_def_comb["data"] == {"cfg": {"y": 2}}

    # Astra P1 #4: nested combinators preserve scalar coercion and enforce sibling minimum
    for inner_comb in ("anyOf", "oneOf"):
        nested_int = {"additionalProperties": {"allOf": [{"type": "integer"}], inner_comb: [{}]}}
        add_min_20 = {"additionalProperties": {"minimum": 20}}
        for branches in ([nested_int, add_min_20], [add_min_20, nested_int]):
            res_fail = validate_json_schema({"allOf": branches}, {"q": "12"}, coerce=True)
            assert res_fail["ok"] is False, f"{inner_comb} bypassed MINIMUM: {res_fail}"
            assert "MINIMUM" in _collect_issue_codes(res_fail["error"]["details"]["issues"])

            res_ok = validate_json_schema({"allOf": branches}, {"q": "25"}, coerce=True)
            assert res_ok["ok"] is True
            assert res_ok["data"] == {"q": 25}
            assert type(res_ok["data"]["q"]) is int

    # Astra P1 #5: exact integer selection beyond IEEE-754 float64 precision in both orders
    big_num = {"additionalProperties": {"type": "number"}}
    big_int = {"additionalProperties": {"type": "integer"}}
    for raw_str, expected in (
        ("9007199254740993", 9007199254740993),
        ("-9007199254740993", -9007199254740993),
    ):
        for branches in ([big_num, big_int], [big_int, big_num]):
            res_big = validate_json_schema({"allOf": branches}, {"q": raw_str}, coerce=True)
            assert res_big["ok"] is True, f"failed for {raw_str} order={branches}: {res_big}"
            assert res_big["data"] == {"q": expected}
            assert type(res_big["data"]["q"]) is int


def _collect_issue_codes(issues: list[dict]) -> set[str]:
    codes: set[str] = set()
    for issue in issues:
        if "code" in issue:
            codes.add(issue["code"])
        for branch_issues in issue.get("branches", ()):
            codes.update(_collect_issue_codes(branch_issues))
    return codes


def test_schema_r05_lens5_p1_regressions() -> None:
    # 1. Tuple coercion + uniqueItems (Astra P1-01 + Carbon P1-1 & P1-2)
    for combinator in ("anyOf", "oneOf"):
        res_fail = validate_json_schema(
            {"type": "array", "items": {"type": "integer"}, combinator: [{"uniqueItems": True}]},
            ("1", 1),
            coerce=True,
        )
        assert res_fail["ok"] is False, f"{combinator} should fail UNIQUE_ITEMS: {res_fail}"
        assert "UNIQUE_ITEMS" in _collect_issue_codes(res_fail["error"]["details"]["issues"])

        # allOf wrapping anyOf/oneOf + tuple array coercion in both branch orders
        for branches in (
            [{combinator: [{"uniqueItems": True}]}, {"type": "array", "items": {"type": "integer"}}],
            [{"type": "array", "items": {"type": "integer"}}, {combinator: [{"uniqueItems": True}]}],
        ):
            res_nested_fail = validate_json_schema(
                {"allOf": branches},
                ("1", 1),
                coerce=True,
            )
            assert res_nested_fail["ok"] is False, f"{combinator} {branches} should fail: {res_nested_fail}"
            assert "UNIQUE_ITEMS" in _collect_issue_codes(res_nested_fail["error"]["details"]["issues"])

        # Fall through to {} branch when uniqueItems fails after tuple coercion
        for branches in ([{"uniqueItems": True}, {}], [{}, {"uniqueItems": True}]):
            res_ok = validate_json_schema(
                {"type": "array", "items": {"type": "integer"}, combinator: branches},
                ("1", 1),
                coerce=True,
            )
            assert res_ok["ok"] is True, f"{combinator} {branches} failed: {res_ok}"
            assert res_ok["data"] == [1, 1]

        # Uncoerced tuple falling through to {} when parent has uniqueItems: True
        for branches in ([{"type": "array", "items": {"type": "integer"}}, {}], [{}, {"type": "array", "items": {"type": "integer"}}]):
            res_tup = validate_json_schema(
                {"uniqueItems": True, combinator: branches},
                ("1", 1),
                coerce=True,
            )
            assert res_tup["ok"] is True, f"{combinator} {branches} failed: {res_tup}"
            assert res_tup["data"] == ("1", 1)

        # Already-coerced list from allOf is not clobbered by uncoerced tuple from anyOf/oneOf
        res_keep_list = validate_json_schema(
            {
                "allOf": [{"type": "array", "items": {"type": "integer"}}],
                combinator: [{"uniqueItems": True}, {}],
            },
            ("1", 1),
            coerce=True,
        )
        assert res_keep_list["ok"] is True, f"{combinator} failed: {res_keep_list}"
        assert res_keep_list["data"] == [1, 1]

        # Union type array in parent still enforces tuple coercion + uniqueItems
        res_union = validate_json_schema(
            {"type": ["string", "array"], "items": {"type": "integer"}, combinator: [{"uniqueItems": True}, {}]},
            ("1", 1),
            coerce=True,
        )
        assert res_union["ok"] is True, f"{combinator} union failed: {res_union}"
        assert res_union["data"] == [1, 1]

    # 2. Sibling allOf defaults (Astra P1-02 + Carbon P1-3)
    for combinator in ("anyOf", "oneOf"):
        res_sib_def = validate_json_schema(
            {
                "type": "object",
                "allOf": [{"properties": {"cfg": {"default": {"y": 2}}}}],
                combinator: [{"additionalProperties": {"required": ["x"]}}, {}],
            },
            {},
        )
        assert res_sib_def["ok"] is True, f"{combinator} failed: {res_sib_def}"
        assert res_sib_def["data"] == {"cfg": {"y": 2}}

        res_sib_num = validate_json_schema(
            {
                "type": "object",
                "allOf": [{"properties": {"q": {"type": "integer", "default": "12"}}}],
                combinator: [{"additionalProperties": {"minimum": 20}}, {}],
            },
            {},
            coerce=True,
        )
        assert res_sib_num["ok"] is True, f"{combinator} failed: {res_sib_num}"
        assert res_sib_num["data"] == {"q": 12}
        assert type(res_sib_num["data"]["q"]) is int

        # Single failing branch must fail (does not ignore sibling default)
        res_sib_fail = validate_json_schema(
            {
                "type": "object",
                "allOf": [{"properties": {"cfg": {"default": {"y": 2}}}}],
                combinator: [{"additionalProperties": {"required": ["x"]}}],
            },
            {},
        )
        assert res_sib_fail["ok"] is False
        assert "REQUIRED" in _collect_issue_codes(res_sib_fail["error"]["details"]["issues"])

    # 3. Parent object-level constraints (Astra P1-03)
    for combinator in ("anyOf", "oneOf"):
        res_req = validate_json_schema(
            {"required": ["cfg"], combinator: [{}, {"properties": {"cfg": {"default": {"y": 2}}}}]},
            {},
        )
        assert res_req["ok"] is True, f"{combinator} required failed: {res_req}"
        assert res_req["data"] == {"cfg": {"y": 2}}

        res_min_p = validate_json_schema(
            {"type": "object", "minProperties": 1, combinator: [{}, {"properties": {"cfg": {"default": 1}}}]},
            {},
        )
        assert res_min_p["ok"] is True, f"{combinator} minProperties failed: {res_min_p}"
        assert res_min_p["data"] == {"cfg": 1}

        res_max_p = validate_json_schema(
            {"type": "object", "maxProperties": 0, combinator: [{"properties": {"cfg": {"default": 1}}}, {}]},
            {},
        )
        assert res_max_p["ok"] is True, f"{combinator} maxProperties failed: {res_max_p}"
        assert res_max_p["data"] == {}

        # Outer-key isolation for minProperties/maxProperties inside nested allOf
        res_outer_max = validate_json_schema(
            {
                "type": "object",
                "properties": {"extra": {"type": "integer"}},
                "allOf": [
                    {
                        "type": "object",
                        "properties": {"x": {"type": "integer"}},
                        "maxProperties": 1,
                        combinator: [{"properties": {"y": {"default": 2}}}, {}],
                    }
                ],
            },
            {"x": 1, "extra": 2},
            strip_unknown=True,
        )
        assert res_outer_max["ok"] is True, f"{combinator} outer maxProperties failed: {res_outer_max}"
        assert res_outer_max["data"] == {"x": 1, "extra": 2}

        res_outer_min = validate_json_schema(
            {
                "type": "object",
                "properties": {"extra": {"type": "integer"}},
                "allOf": [
                    {
                        "type": "object",
                        "properties": {"x": {"type": "integer"}},
                        "minProperties": 2,
                        combinator: [{}, {"properties": {"y": {"default": 2}}}],
                    }
                ],
            },
            {"x": 1, "extra": 2},
            strip_unknown=True,
        )
        assert res_outer_min["ok"] is True, f"{combinator} outer minProperties failed: {res_outer_min}"
        assert res_outer_min["data"] == {"x": 1, "extra": 2, "y": 2}

    # 4. Nested alternatives vs outer sibling allOf constraints (Astra P1-04)
    for combinator in ("anyOf", "oneOf"):
        for branches in (
            [{"items": {"type": "integer"}}, {combinator: [{"uniqueItems": True}, {}]}],
            [{combinator: [{"uniqueItems": True}, {}]}, {"items": {"type": "integer"}}],
            [{"items": {"type": "integer"}}, {combinator: [{}, {"uniqueItems": True}]}],
            [{combinator: [{}, {"uniqueItems": True}]}, {"items": {"type": "integer"}}],
        ):
            res_arr_alt = validate_json_schema({"allOf": branches}, ["1", 1], coerce=True)
            assert res_arr_alt["ok"] is True, f"{combinator} {branches} failed: {res_arr_alt}"
            assert res_arr_alt["data"] == [1, 1]

        for branches in (
            [{"properties": {"q": {"type": "integer"}}}, {combinator: [{"additionalProperties": {"minimum": 20}}, {}]}],
            [{combinator: [{"additionalProperties": {"minimum": 20}}, {}]}, {"properties": {"q": {"type": "integer"}}}],
            [{"properties": {"q": {"type": "integer"}}}, {combinator: [{}, {"additionalProperties": {"minimum": 20}}]}],
            [{combinator: [{}, {"additionalProperties": {"minimum": 20}}]}, {"properties": {"q": {"type": "integer"}}}],
        ):
            res_obj_alt = validate_json_schema({"allOf": branches}, {"q": "12"}, coerce=True)
            assert res_obj_alt["ok"] is True, f"{combinator} {branches} failed: {res_obj_alt}"
            assert res_obj_alt["data"] == {"q": 12}
            assert type(res_obj_alt["data"]["q"]) is int

        # Nested allOf inside allOf still propagates enclosing sibling constraints
        res_deep = validate_json_schema(
            {"allOf": [{"items": {"type": "integer"}}, {"allOf": [{combinator: [{"uniqueItems": True}, {}]}]}]},
            ["1", 1],
            coerce=True,
        )
        assert res_deep["ok"] is True, f"{combinator} deep allOf failed: {res_deep}"
        assert res_deep["data"] == [1, 1]

    # 5. Scalar candidate coercion + parent integer coercion (Astra P1-05)
    for combinator in ("anyOf", "oneOf"):
        for raw_str, expected in (
            ("9007199254740993", 9007199254740993),
            ("-9007199254740993", -9007199254740993),
            ("12", 12),
        ):
            res_scalar = validate_json_schema(
                {"type": "integer", combinator: [{"type": "number"}]},
                raw_str,
                coerce=True,
            )
            assert res_scalar["ok"] is True, f"{combinator} {raw_str} failed: {res_scalar}"
            assert res_scalar["data"] == expected
            assert type(res_scalar["data"]) is int

        # Exact integer revalidated against branch numeric bounds
        res_bound_fail = validate_json_schema(
            {"type": "integer", combinator: [{"type": "number", "maximum": 9007199254740992}]},
            "9007199254740993",
            coerce=True,
        )
        assert res_bound_fail["ok"] is False
        assert "MAXIMUM" in _collect_issue_codes(res_bound_fail["error"]["details"]["issues"])


def test_schema_r06_exact_combinator_substitution_regressions() -> None:
    for combinator in ("anyOf", "oneOf"):
        # Astra P1-01: tuple coercion + branch uniqueItems falls through to {}
        res_p1_01 = validate_json_schema(
            {"type": "array", combinator: [{"uniqueItems": True}, {}]},
            (1, 1),
            coerce=True,
        )
        assert res_p1_01["ok"] is True, f"P1-01 {combinator}: {res_p1_01}"
        assert res_p1_01["data"] == [1, 1]

        # Astra P1-02: tuple exports both _out_item_schemas and _out_unique_items
        res_p1_02_fail = validate_json_schema(
            {"type": "array", combinator: [{"items": {"type": "integer"}, "uniqueItems": True}]},
            ("1", 1),
            coerce=True,
        )
        assert res_p1_02_fail["ok"] is False, f"P1-02 {combinator} should fail: {res_p1_02_fail}"
        assert "UNIQUE_ITEMS" in _collect_issue_codes(res_p1_02_fail["error"]["details"]["issues"])

        res_p1_02_ok = validate_json_schema(
            {"type": "array", combinator: [{"items": {"type": "integer"}}]},
            ("1", 1),
            coerce=True,
        )
        assert res_p1_02_ok["ok"] is True, f"P1-02 {combinator} coerce failed: {res_p1_02_ok}"
        assert res_p1_02_ok["data"] == [1, 1]

        # Astra P1-03: sibling allOf default checked against combinator branch minimum
        res_p1_03 = validate_json_schema(
            {
                "allOf": [{"properties": {"x": {"default": 1}}}],
                combinator: [{"properties": {"x": {"default": 2, "minimum": 2}}}, {}],
            },
            {},
        )
        assert res_p1_03["ok"] is True, f"P1-03 {combinator}: {res_p1_03}"
        assert res_p1_03["data"] == {"x": 1}

        # Astra P1-05: parent required / minProperties / maxProperties with nested allOf combinator
        res_p1_05_req = validate_json_schema(
            {"required": ["x"], "allOf": [{combinator: [{}, {"properties": {"x": {"default": 1}}}]}]},
            {},
        )
        assert res_p1_05_req["ok"] is True, f"P1-05 req {combinator}: {res_p1_05_req}"
        assert res_p1_05_req["data"] == {"x": 1}

        res_p1_05_min = validate_json_schema(
            {"minProperties": 1, "allOf": [{combinator: [{}, {"properties": {"x": {"default": 1}}}]}]},
            {},
        )
        assert res_p1_05_min["ok"] is True, f"P1-05 min {combinator}: {res_p1_05_min}"
        assert res_p1_05_min["data"] == {"x": 1}

        res_p1_05_max = validate_json_schema(
            {"maxProperties": 0, "allOf": [{combinator: [{}, {"properties": {"x": {"default": 1}}}]}]},
            {},
        )
        assert res_p1_05_max["ok"] is True, f"P1-05 max {combinator}: {res_p1_05_max}"
        assert res_p1_05_max["data"] == {}

        # Astra P1-06: nested combinators inside allOf against sibling items coercion
        res_p1_06 = validate_json_schema(
            {"allOf": [{"items": {"type": "integer"}}, {"anyOf": [{combinator: [{"uniqueItems": True}, {}]}]}]},
            ["1", 1],
            coerce=True,
        )
        assert res_p1_06["ok"] is True, f"P1-06 {combinator}: {res_p1_06}"
        assert res_p1_06["data"] == [1, 1]

        # Astra P1-07: exact integer coercion through nested allOf + combinator type: number
        res_p1_07 = validate_json_schema(
            {"type": "integer", "allOf": [{combinator: [{"type": "number"}]}]},
            "9007199254740993",
            coerce=True,
        )
        assert res_p1_07["ok"] is True, f"P1-07 {combinator}: {res_p1_07}"
        assert res_p1_07["data"] == 9007199254740993
        assert type(res_p1_07["data"]) is int

        # Astra P1-08: exact integer retry succeeds against minimum > float64 precision; maximum still fails
        res_p1_08_ok = validate_json_schema(
            {"type": "integer", combinator: [{"type": "number", "minimum": 9007199254740993}]},
            "9007199254740993",
            coerce=True,
        )
        assert res_p1_08_ok["ok"] is True, f"P1-08 min {combinator}: {res_p1_08_ok}"
        assert res_p1_08_ok["data"] == 9007199254740993
        assert type(res_p1_08_ok["data"]) is int

        res_p1_08_fail = validate_json_schema(
            {"type": "integer", combinator: [{"type": "number", "maximum": 9007199254740992}]},
            "9007199254740993",
            coerce=True,
        )
        assert res_p1_08_fail["ok"] is False, f"P1-08 max {combinator} should fail: {res_p1_08_fail}"
        assert "MAXIMUM" in _collect_issue_codes(res_p1_08_fail["error"]["details"]["issues"])

    # Astra P1-04: sibling anyOf + oneOf with parent required / minProperties
    res_p1_04_req = validate_json_schema(
        {"required": ["x"], "anyOf": [{}], "oneOf": [{"properties": {"x": {"default": 1}}}]},
        {},
    )
    assert res_p1_04_req["ok"] is True, res_p1_04_req
    assert res_p1_04_req["data"] == {"x": 1}

    res_p1_04_min = validate_json_schema(
        {"minProperties": 1, "anyOf": [{}], "oneOf": [{"properties": {"x": {"default": 1}}}]},
        {},
    )
    assert res_p1_04_min["ok"] is True, res_p1_04_min
    assert res_p1_04_min["data"] == {"x": 1}

    # Carbon R06 P1-1: tuple coercion + uniqueItems rejects failing branch and falls through accurately
    res_carbon_1a_fail = validate_json_schema(
        {"type": "array", "uniqueItems": True, "anyOf": [{"items": {"type": "integer"}}]},
        ("1", 1),
        coerce=True,
    )
    assert res_carbon_1a_fail["ok"] is False, res_carbon_1a_fail
    assert "UNIQUE_ITEMS" in _collect_issue_codes(res_carbon_1a_fail["error"]["details"]["issues"])

    res_carbon_1a = validate_json_schema(
        {"type": "array", "uniqueItems": True, "anyOf": [{"items": {"type": "integer"}}, {}]},
        ("1", 1),
        coerce=True,
    )
    assert res_carbon_1a["ok"] is True, res_carbon_1a
    assert res_carbon_1a["data"] == ["1", 1]

    res_carbon_1b_fail = validate_json_schema(
        {"allOf": [{"items": {"type": "integer"}}, {"anyOf": [{"type": "array", "uniqueItems": True}]}]},
        ("1", 1),
        coerce=True,
    )
    assert res_carbon_1b_fail["ok"] is False, res_carbon_1b_fail
    assert "UNIQUE_ITEMS" in _collect_issue_codes(res_carbon_1b_fail["error"]["details"]["issues"])

    res_carbon_1b = validate_json_schema(
        {"allOf": [{"items": {"type": "integer"}}, {"anyOf": [{"type": "array", "uniqueItems": True}, {}]}]},
        ("1", 1),
        coerce=True,
    )
    assert res_carbon_1b["ok"] is True, res_carbon_1b
    assert res_carbon_1b["data"] == ("1", 1)

    # Carbon R06 P1-2: additionalProperties: False with allOf declared prop + nested anyOf
    res_carbon_2 = validate_json_schema(
        {
            "type": "object",
            "additionalProperties": False,
            "allOf": [{"properties": {"x": {"type": "integer"}}}, {"anyOf": [{}]}],
        },
        {"x": 1},
    )
    assert res_carbon_2["ok"] is True, res_carbon_2
    assert res_carbon_2["data"] == {"x": 1}

    res_carbon_2_req = validate_json_schema(
        {
            "type": "object",
            "required": ["x"],
            "allOf": [{"properties": {"x": {"type": "integer"}}}, {"anyOf": [{}]}],
        },
        {},
    )
    assert res_carbon_2_req["ok"] is False
    assert "REQUIRED" in _collect_issue_codes(res_carbon_2_req["error"]["details"]["issues"])

    res_carbon_2_min = validate_json_schema(
        {
            "type": "object",
            "minProperties": 1,
            "allOf": [{"properties": {"x": {"type": "integer"}}}, {"anyOf": [{}]}],
        },
        {},
    )
    assert res_carbon_2_min["ok"] is False
    assert "MIN_PROPERTIES" in _collect_issue_codes(res_carbon_2_min["error"]["details"]["issues"])

    # Branch budget guard prevents exponential DoS on adversarial combinators
    adversarial = {"allOf": [{"oneOf": [{"const": 1}, {"const": 1}]} for _ in range(12)]}
    res_budget = validate_json_schema(adversarial, 1)
    assert res_budget["ok"] is False
    assert res_budget["error"]["code"] == "SCHEMA_BRANCH_LIMIT"


def test_r07_schema_parent_coercion_budget_tuple_bounds_and_nested_exact_int() -> None:
    # R07 P1-01 (Carbon + Astra): parent coercion rechecks branchless allOf scalar constraints
    res_p1_01 = validate_json_schema(
        {"type": "integer", "anyOf": [{"maximum": 9007199254740992}]},
        "9007199254740993",
        coerce=True,
    )
    assert res_p1_01["ok"] is False, res_p1_01
    assert "MAXIMUM" in _collect_issue_codes(res_p1_01["error"]["details"]["issues"])

    # R07 P1-02 (Astra): single allOf items branch avoids redundant re-validation under budget
    res_p1_02 = validate_json_schema(
        {"allOf": [{"items": {"oneOf": [{"type": "string"}, {"type": "integer"}]}}]},
        [1] * 65,
    )
    assert res_p1_02["ok"] is True, res_p1_02
    assert len(res_p1_02["data"]) == 65

    # R07 P1-03 (Astra): tuple coercion preserves branch-local minItems/maxItems
    res_p1_03_min = validate_json_schema(
        {"type": "array", "anyOf": [{"items": {"type": "integer"}, "minItems": 2, "uniqueItems": True}, {}]},
        ("1",),
        coerce=True,
    )
    assert res_p1_03_min["ok"] is True, res_p1_03_min
    assert res_p1_03_min["data"] == ["1"]

    res_p1_03_max = validate_json_schema(
        {"type": "array", "anyOf": [{"items": {"type": "integer"}, "maxItems": 1}, {}]},
        ("1", "2"),
        coerce=True,
    )
    assert res_p1_03_max["ok"] is True, res_p1_03_max
    assert res_p1_03_max["data"] == ["1", "2"]

    # R07 P1-04 (Astra): nested property & array item exact-integer retry preserves precision
    res_p1_04_obj = validate_json_schema(
        {
            "properties": {"x": {"type": "integer"}},
            "anyOf": [{"properties": {"x": {"type": "number", "minimum": 9007199254740993}}}],
        },
        {"x": "9007199254740993"},
        coerce=True,
    )
    assert res_p1_04_obj["ok"] is True, res_p1_04_obj
    assert res_p1_04_obj["data"] == {"x": 9007199254740993}
    assert type(res_p1_04_obj["data"]["x"]) is int

    res_p1_04_arr = validate_json_schema(
        {
            "items": {"type": "integer"},
            "anyOf": [{"items": {"type": "number", "minimum": 9007199254740993}}],
        },
        ["9007199254740993"],
        coerce=True,
    )
    assert res_p1_04_arr["ok"] is True, res_p1_04_arr
    assert res_p1_04_arr["data"] == [9007199254740993]
    assert type(res_p1_04_arr["data"][0]) is int

    # Sibling outer key preserved during nested exact-integer retry + additionalProperties hint
    res_p1_04_sibling = validate_json_schema(
        {
            "properties": {"x": {"type": "integer"}, "keep": {"type": "string"}},
            "anyOf": [{"properties": {"x": {"type": "number", "minimum": 9007199254740993}}}],
        },
        {"x": "9007199254740993", "keep": "ok"},
        coerce=True,
        strip_unknown=True,
    )
    assert res_p1_04_sibling["ok"] is True, res_p1_04_sibling
    assert res_p1_04_sibling["data"] == {"x": 9007199254740993, "keep": "ok"}
    assert type(res_p1_04_sibling["data"]["x"]) is int

    res_p1_04_add = validate_json_schema(
        {
            "additionalProperties": {"type": "integer"},
            "anyOf": [{"additionalProperties": {"type": "number", "minimum": 9007199254740993}}],
        },
        {"dyn": "9007199254740993"},
        coerce=True,
    )
    assert res_p1_04_add["ok"] is True, res_p1_04_add
    assert res_p1_04_add["data"] == {"dyn": 9007199254740993}
    assert type(res_p1_04_add["data"]["dyn"]) is int


def test_r08_schema_mixed_additional_props_and_nested_all_of_exact_ints() -> None:
    # R08 Astra P1-01: mixed additionalProperties integer + properties number in both orders
    b_add = {"additionalProperties": {"type": "integer"}}
    b_prop = {"properties": {"x": {"type": "number", "minimum": 9007199254740993}}}
    for branches in ([b_add, b_prop], [b_prop, b_add]):
        res = validate_json_schema({"allOf": branches}, {"x": "9007199254740993"}, coerce=True)
        assert res["ok"] is True, res
        assert res["data"] == {"x": 9007199254740993}
        assert type(res["data"]["x"]) is int

    # R08 Astra P1-02: nested allOf integer hints for arrays and objects
    res_arr = validate_json_schema(
        {
            "allOf": [
                {"allOf": [{"items": {"type": "integer"}}]},
                {"items": {"type": "number", "minimum": 9007199254740993}},
            ]
        },
        ["9007199254740993"],
        coerce=True,
    )
    assert res_arr["ok"] is True, res_arr
    assert res_arr["data"] == [9007199254740993]
    assert type(res_arr["data"][0]) is int

    res_obj = validate_json_schema(
        {
            "allOf": [
                {"allOf": [{"properties": {"x": {"type": "integer"}}}]},
                {"properties": {"x": {"type": "number", "minimum": 9007199254740993}}},
            ]
        },
        {"x": "9007199254740993"},
        coerce=True,
    )
    assert res_obj["ok"] is True, res_obj
    assert res_obj["data"] == {"x": 9007199254740993}
    assert type(res_obj["data"]["x"]) is int
