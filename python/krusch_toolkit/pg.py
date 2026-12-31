"""
PostgreSQL & pgvector Lego Bricks — SQL-injection-guarded identifiers, safe URI builder,
1024d pgvector literal formatting, idempotent transactional migrations, and cosine search.

Imports cleanly in bare Python 3.11+ without requiring a running PostgreSQL server or psycopg2.
"""

from __future__ import annotations

import contextlib
import ipaddress
import os
import re
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import quote

from krusch_toolkit.embeddings import DEFAULT_EMBED_DIMS, validate_vector_dimension
from krusch_toolkit.fastapi_app import ok_envelope

__all__ = [
    "DEFAULT_ALLOWED_PG_FUNCTIONS",
    "assert_safe_pg_identifier",
    "assert_safe_read_only_sql",
    "build_pg_connection_string",
    "execute_read_only_sql",
    "format_pgvector_literal",
    "run_sql_migrations",
    "pg_vector_search",
]

_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_UNSAFE_HOST_RE = re.compile(r"[\s/@?#\\\x00]")
_LEADING_WHERE_RE = re.compile(r"^WHERE(?:\s+|$)", re.IGNORECASE)
_DISALLOWED_WHERE_KEYWORDS_RE = re.compile(
    r"(?<![\w$])(?:"
    r"SELECT|TABLE|VALUES|WITH(?!\s+TIME\s+ZONE(?![\w$]))|UNION|INTERSECT|EXCEPT|INTO|COPY|"
    r"INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXECUTE|PREPARE|"
    r"DEALLOCATE|CALL|DO|SET|SHOW|RESET|DISCARD|FETCH|MOVE|DECLARE|CLOSE|LOCK|LISTEN|"
    r"UNLISTEN|NOTIFY|LOAD|VACUUM|ANALYZE|EXPLAIN|CLUSTER|REINDEX|REFRESH|CHECKPOINT|"
    r"COMMENT|SECURITY|PG_NOTIFY|SET_CONFIG|CURRENT_SETTING|CURRENT_USER|SESSION_USER|"
    r"SYSTEM_USER|USER|CURRENT_ROLE|CURRENT_DATABASE|CURRENT_SCHEMA|CURRENT_CATALOG|"
    r"REGCLASS|REGPROC|REGPROCEDURE|REGOPER|REGOPERATOR|REGTYPE|REGROLE|REGNAMESPACE|"
    r"REGCONFIG|REGDICTIONARY|PG_SLEEP|PG_READ_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|"
    r"PG_STAT_FILE|PG_TERMINATE_BACKEND|PG_CANCEL_BACKEND|PG_RELOAD_CONF|"
    r"PG_ROTATE_LOGFILE|PG_ADVISORY_LOCK|PG_ADVISORY_XACT_LOCK|LO_IMPORT|LO_EXPORT|DBLINK|"
    r"QUERY_TO_XML|QUERY_TO_XMLSCHEMA|QUERY_TO_XML_AND_XMLSCHEMA|"
    r"TABLE_TO_XML|TABLE_TO_XMLSCHEMA|TABLE_TO_XML_AND_XMLSCHEMA|"
    r"CURSOR_TO_XML|CURSOR_TO_XMLSCHEMA|SCHEMA_TO_XML|SCHEMA_TO_XMLSCHEMA|"
    r"SCHEMA_TO_XML_AND_XMLSCHEMA|DATABASE_TO_XML|DATABASE_TO_XMLSCHEMA|"
    r"DATABASE_TO_XML_AND_XMLSCHEMA|XMLTABLE|JSON_TABLE|XPATH|XPATH_EXISTS|XMLPARSE"
    r")(?![\w$])",
    re.IGNORECASE,
)
_SCHEMA_QUALIFIED_CALL_RE = re.compile(
    r"(?<![\w$])[^\W\d][\w$]*\s*\.\s*(?:[^\W\d][\w$]*|_ident_)\s*\("
)
_CALLABLE_TOKEN_RE = re.compile(r"(?<![\w$])([^\W\d][\w$]*)\s*\(")
_SAFE_WHERE_CALLABLES = frozenset(
    {
        "AND",
        "OR",
        "NOT",
        "IN",
        "ANY",
        "SOME",
        "ALL",
        "SIMILAR",
        "SYMMETRIC",
        "ASYMMETRIC",
        "BETWEEN",
        "IS",
        "DISTINCT",
        "CASE",
        "WHEN",
        "THEN",
        "ELSE",
        "COALESCE",
        "NULLIF",
        "GREATEST",
        "LEAST",
        "CAST",
        "ROW",
        "LOWER",
        "UPPER",
        "TRIM",
        "BTRIM",
        "LTRIM",
        "RTRIM",
        "LENGTH",
        "CHAR_LENGTH",
        "CHARACTER_LENGTH",
        "OCTET_LENGTH",
        "SUBSTRING",
        "SUBSTR",
        "LEFT",
        "RIGHT",
        "LPAD",
        "RPAD",
        "REPLACE",
        "SPLIT_PART",
        "STARTS_WITH",
        "POSITION",
        "STRPOS",
        "CONCAT",
        "CONCAT_WS",
        "ABS",
        "MOD",
        "ROUND",
        "TRUNC",
        "CEIL",
        "CEILING",
        "FLOOR",
        "SIGN",
        "SQRT",
        "POWER",
        "NOW",
        "DATE_TRUNC",
        "DATE_PART",
        "EXTRACT",
        "AGE",
        "TO_CHAR",
        "TO_DATE",
        "TO_TIMESTAMP",
        "TO_NUMBER",
        "ARRAY_LENGTH",
        "ARRAY_POSITION",
        "CARDINALITY",
        "JSONB_EXTRACT_PATH_TEXT",
        "JSON_EXTRACT_PATH_TEXT",
        "JSONB_TYPEOF",
        "JSON_TYPEOF",
        "JSONB_ARRAY_LENGTH",
        "JSON_ARRAY_LENGTH",
        "VARCHAR",
        "CHAR",
        "CHARACTER",
        "VARYING",
        "NUMERIC",
        "DECIMAL",
        "BIT",
        "VARBIT",
        "TIMESTAMP",
        "TIMESTAMPTZ",
        "TIME",
        "TIMETZ",
        "INTERVAL",
        "VECTOR",
        "SPARSEVEC",
    }
)


def assert_safe_pg_identifier(identifier: str, label: str = "identifier") -> str:
    """Validate a PostgreSQL identifier against SQL injection (`^[A-Za-z_][A-Za-z0-9_]*$`)."""
    if not isinstance(identifier, str):
        raise ValueError(f"[pg] Unsafe SQL {label}: expected str, got {type(identifier).__name__}.")
    cleaned = identifier.strip()
    if not _IDENT_RE.fullmatch(cleaned):
        raise ValueError(
            f'[pg] Unsafe SQL {label}: "{identifier}". Must match ^[A-Za-z_][A-Za-z0-9_]*$.'
        )
    return cleaned


def build_pg_connection_string(config: dict[str, Any] | None = None) -> str:
    """
    Resolve a PostgreSQL connection URL from `config["url"]`, `DATABASE_URL`, or URI-encoded
    connection parameters while validating host characters and TCP port bounds (`1..65535`).
    """
    if config is not None and not isinstance(config, dict):
        raise ValueError(f"[pg] config must be a dict or None, got {type(config).__name__}.")

    cfg = config or {}
    direct_url = cfg.get("url")
    if isinstance(direct_url, str) and direct_url.strip():
        clean_url = direct_url.strip()
        if any(ch in clean_url for ch in ("\r", "\n", "\x00")):
            raise ValueError("[pg] Connection URL must not contain CR/LF/NUL characters.")
        return clean_url

    component_keys = ("host", "port", "user", "password", "database", "db_name", "dbname")
    has_explicit_components = any(cfg.get(k) is not None for k in component_keys)
    env_url = os.environ.get("DATABASE_URL")
    if not has_explicit_components and isinstance(env_url, str) and env_url.strip():
        clean_env_url = env_url.strip()
        if any(ch in clean_env_url for ch in ("\r", "\n", "\x00")):
            raise ValueError("[pg] DATABASE_URL must not contain CR/LF/NUL characters.")
        return clean_env_url

    raw_host_val = cfg["host"] if cfg.get("host") is not None else os.environ.get("PGHOST", "127.0.0.1")
    if not isinstance(raw_host_val, str) or not raw_host_val.strip():
        raise ValueError("[pg] PostgreSQL host must be a non-empty string.")
    raw_host = raw_host_val.strip()
    if _UNSAFE_HOST_RE.search(raw_host) or "%" in raw_host:
        raise ValueError(f'[pg] Unsafe characters in PostgreSQL host: "{raw_host_val}".')

    if ":" in raw_host or "[" in raw_host or "]" in raw_host:
        ipv6_candidate = (
            raw_host[1:-1] if raw_host.startswith("[") and raw_host.endswith("]") else raw_host
        )
        try:
            ipaddress.IPv6Address(ipv6_candidate)
        except ValueError as exc:
            raise ValueError(f'[pg] Invalid PostgreSQL host or IPv6 literal: "{raw_host_val}".') from exc
        formatted_host = f"[{ipv6_candidate}]"
    else:
        formatted_host = raw_host

    raw_port = cfg["port"] if cfg.get("port") is not None else os.environ.get("PGPORT", 5432)
    if isinstance(raw_port, bool):
        raise ValueError("[pg] PostgreSQL port must be an integer in 1..65535, got bool.")
    try:
        port_int = int(raw_port)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"[pg] Invalid PostgreSQL port: {raw_port!r}.") from exc
    if not (1 <= port_int <= 65535):
        raise ValueError(f"[pg] PostgreSQL port out of range (1..65535): {port_int}.")

    user = str(cfg["user"] if cfg.get("user") is not None else os.environ.get("PGUSER", "postgres"))
    password = str(
        cfg["password"] if cfg.get("password") is not None else os.environ.get("PGPASSWORD", "")
    )
    raw_db = (
        cfg.get("database")
        if cfg.get("database") is not None
        else cfg.get("db_name")
        if cfg.get("db_name") is not None
        else cfg.get("dbname")
        if cfg.get("dbname") is not None
        else os.environ.get("PGDATABASE", "postgres")
    )
    db_name = str(raw_db)
    if not db_name:
        raise ValueError("[pg] PostgreSQL database name must be non-empty.")

    return (
        f"postgresql://{quote(user, safe='')}:{quote(password, safe='')}"
        f"@{formatted_host}:{port_int}/{quote(db_name, safe='')}"
    )


def format_pgvector_literal(vector: Sequence[float], expected_dims: int = DEFAULT_EMBED_DIMS) -> str:
    """Validate dimensionality and finite float components (rejecting `bool`), formatting a pgvector literal."""
    if isinstance(expected_dims, bool) or not isinstance(expected_dims, int) or expected_dims <= 0:
        raise ValueError(f"[pgvector] expected_dims must be a positive int, got {expected_dims!r}.")
    if vector is None or isinstance(vector, (str, bytes, bytearray)) or not isinstance(vector, Sequence):
        raise ValueError(f"[pgvector] Expected sequence of floats, got {type(vector).__name__}.")

    for elem in vector:
        if isinstance(elem, bool) or not isinstance(elem, (int, float)):
            raise ValueError(f"[pgvector] Vector contains non-numeric element: {type(elem).__name__}.")

    validated = validate_vector_dimension(list(vector), expected_dim=expected_dims, context="pgvector")
    if validated is None:
        raise ValueError("[pgvector] Vector cannot be None.")

    formatted_vals = [f"{(0.0 if float(v) == 0.0 else float(v)):.10g}" for v in validated]
    return "[" + ",".join(formatted_vals) + "]"


def _acquire_dbapi_connection(conn_or_engine: Any, caller: str) -> tuple[Any, bool]:
    if callable(getattr(conn_or_engine, "cursor", None)):
        return conn_or_engine, False
    raw_conn_fn = getattr(conn_or_engine, "raw_connection", None)
    if callable(raw_conn_fn):
        return raw_conn_fn(), True
    raise ValueError(
        f"[{caller}] Expected DB-API2 connection (.cursor()) or SQLAlchemy Engine (.raw_connection())."
    )


def _close_quietly(resource: Any) -> None:
    close_fn = getattr(resource, "close", None)
    if callable(close_fn):
        with contextlib.suppress(Exception):
            close_fn()


def _is_ident_or_prefix_char(ch: str) -> bool:
    return bool(ch) and (ch.isalnum() or ch in ("_", "&", "$") or ord(ch) >= 0x80)


def _sanitize_where_sql(where_sql: str, *, expected_param_count: int = 0) -> str:
    if not isinstance(where_sql, str):
        raise ValueError(f"[pg.vector_search] where_sql must be a str, got {type(where_sql).__name__}.")
    if "\x00" in where_sql:
        raise ValueError("[pg.vector_search] NUL byte disallowed in where_sql.")

    raw_stripped = where_sql.strip()
    if not raw_stripped:
        if expected_param_count != 0:
            raise ValueError("[pg.vector_search] params cannot be supplied when where_sql is empty.")
        return ""

    if raw_stripped.upper() == "WHERE":
        raise ValueError("[pg.vector_search] Empty WHERE keyword in where_sql.")

    cleaned = _LEADING_WHERE_RE.sub("", raw_stripped, count=1).strip()
    if not cleaned:
        raise ValueError("[pg.vector_search] Empty WHERE predicate in where_sql.")

    in_single = False
    in_double = False
    paren_depth = 0
    placeholder_count = 0
    unquoted_chars: list[str] = []
    idx = 0
    length = len(cleaned)

    while idx < length:
        ch = cleaned[idx]
        nxt = cleaned[idx + 1] if idx + 1 < length else ""

        if in_single:
            if ch == "\\":
                raise ValueError("[pg.vector_search] Backslash escapes disallowed in where_sql literals.")
            if ch == "%":
                raise ValueError(
                    "[pg.vector_search] '%' disallowed inside quoted literals in where_sql (bind via %s params)."
                )
            if ch == "'" and nxt == "'":
                idx += 2
                continue
            if ch == "'":
                in_single = False
            idx += 1
            continue

        if in_double:
            if ch == "%":
                raise ValueError(
                    "[pg.vector_search] '%' disallowed inside quoted identifiers in where_sql."
                )
            if ch == '"' and nxt == '"':
                idx += 2
                continue
            if ch == '"':
                in_double = False
                look = idx + 1
                while look < length and cleaned[look].isspace():
                    look += 1
                if look < length and cleaned[look] == "(":
                    raise ValueError(
                        "[pg.vector_search] Disallowed double-quoted function call in where_sql."
                    )
            idx += 1
            continue

        if ch == "'":
            prev = cleaned[idx - 1] if idx > 0 else ""
            if _is_ident_or_prefix_char(prev):
                raise ValueError(
                    "[pg.vector_search] Prefixed PostgreSQL string literals disallowed in where_sql (use %s params)."
                )
            in_single = True
            unquoted_chars.append(" ")
            idx += 1
            continue

        if ch == '"':
            prev = cleaned[idx - 1] if idx > 0 else ""
            if _is_ident_or_prefix_char(prev):
                raise ValueError(
                    "[pg.vector_search] Prefixed or Unicode-escaped identifiers disallowed in where_sql."
                )
            in_double = True
            unquoted_chars.append(" _ident_ ")
            idx += 1
            continue

        if ch == "$":
            raise ValueError("[pg.vector_search] Dollar-quoting disallowed in where_sql (use %s params).")

        if ch == "%":
            prev = cleaned[idx - 1] if idx > 0 else ""
            after = cleaned[idx + 2] if idx + 2 < length else ""
            if (
                nxt != "s"
                or (prev and (prev.isalnum() or prev in ("_", "$") or ord(prev) >= 0x80))
                or (after and (after.isalnum() or after in ("_", "$") or ord(after) >= 0x80))
            ):
                raise ValueError(
                    "[pg.vector_search] Invalid '%' token in where_sql (only positional %s placeholders are allowed)."
                )
            placeholder_count += 1
            unquoted_chars.append(" __param__ ")
            idx += 2
            continue

        if (
            ch in (";", "\\")
            or (ch == "-" and nxt == "-")
            or (ch == "/" and nxt == "*")
            or (ch == "*" and nxt == "/")
        ):
            raise ValueError("[pg.vector_search] Unsafe SQL token disallowed in where_sql.")

        if ch == "(":
            paren_depth += 1
        elif ch == ")":
            paren_depth -= 1
            if paren_depth < 0:
                raise ValueError("[pg.vector_search] Unbalanced parentheses in where_sql.")

        unquoted_chars.append(ch)
        idx += 1

    if in_single or in_double or paren_depth != 0:
        raise ValueError("[pg.vector_search] Unclosed quote or unbalanced parentheses in where_sql.")

    unquoted = "".join(unquoted_chars)
    if _DISALLOWED_WHERE_KEYWORDS_RE.search(unquoted):
        raise ValueError("[pg.vector_search] Disallowed SQL keyword in where_sql.")

    if _SCHEMA_QUALIFIED_CALL_RE.search(unquoted):
        raise ValueError("[pg.vector_search] Disallowed schema-qualified function call in where_sql.")

    for call_match in _CALLABLE_TOKEN_RE.finditer(unquoted):
        fn_name = call_match.group(1).upper()
        if fn_name == "_IDENT_":
            raise ValueError("[pg.vector_search] Disallowed double-quoted function call in where_sql.")
        if fn_name not in _SAFE_WHERE_CALLABLES:
            raise ValueError(
                f'[pg.vector_search] Disallowed SQL function "{call_match.group(1)}" in where_sql.'
            )

    if placeholder_count != expected_param_count:
        raise ValueError(
            f"[pg.vector_search] Placeholder count mismatch in where_sql: "
            f"found {placeholder_count} %s placeholder(s), got {expected_param_count} param(s)."
        )

    return cleaned


def run_sql_migrations(
    conn_or_engine: Any,
    migrations: Sequence[dict[str, str]],
    *,
    table_name: str = "schema_migrations",
) -> dict[str, Any]:
    """
    Execute idempotent `{"id": ..., "sql": ...}` migrations transactionally across DB-API2
    connections or SQLAlchemy `Engine` instances and return an INV-LEGO-01 envelope.
    """
    safe_table = assert_safe_pg_identifier(table_name, "table_name")
    if isinstance(migrations, (str, bytes)) or not isinstance(migrations, Sequence):
        raise ValueError("[pg.migrate] migrations must be a sequence of {'id', 'sql'} dicts.")

    validated_migrations: list[tuple[str, str]] = []
    for item in migrations:
        if not isinstance(item, Mapping):
            raise ValueError("[pg.migrate] Each migration must be a mapping with 'id' and 'sql'.")
        raw_id = item.get("id")
        raw_sql = item.get("sql")
        if not isinstance(raw_id, str) or not raw_id.strip():
            raise ValueError("[pg.migrate] Each migration must define a non-empty string 'id'.")
        if not isinstance(raw_sql, str) or not raw_sql.strip():
            raise ValueError(f"[pg.migrate] Migration '{raw_id.strip()}' must define non-empty 'sql'.")
        validated_migrations.append((raw_id.strip(), raw_sql))

    conn, owns_conn = _acquire_dbapi_connection(conn_or_engine, "pg.migrate")
    commit_fn = getattr(conn, "commit", None)
    rollback_fn = getattr(conn, "rollback", None)
    try:
        cur = conn.cursor()
        try:
            cur.execute(
                f"CREATE TABLE IF NOT EXISTS {safe_table} ("
                "id TEXT PRIMARY KEY, "
                "applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()"
                ")"
            )
            cur.execute(f"SELECT id FROM {safe_table}")
            existing_rows = cur.fetchall() or []
            if callable(commit_fn):
                commit_fn()
        except Exception:
            if callable(rollback_fn):
                with contextlib.suppress(Exception):
                    rollback_fn()
            raise
        finally:
            _close_quietly(cur)

        applied_set = {
            str(row["id"] if isinstance(row, Mapping) else row[0])
            for row in existing_rows
        }

        applied: list[str] = []
        skipped: list[str] = []

        for mig_id, mig_sql in validated_migrations:
            if mig_id in applied_set:
                skipped.append(mig_id)
                continue

            mig_cur = conn.cursor()
            try:
                mig_cur.execute(mig_sql)
                mig_cur.execute(f"INSERT INTO {safe_table} (id) VALUES (%s)", (mig_id,))
                if callable(commit_fn):
                    commit_fn()
            except Exception:
                if callable(rollback_fn):
                    with contextlib.suppress(Exception):
                        rollback_fn()
                raise
            finally:
                _close_quietly(mig_cur)

            applied_set.add(mig_id)
            applied.append(mig_id)

        return ok_envelope(
            "pg.migrate",
            f"Applied {len(applied)} migration(s), skipped {len(skipped)}",
            {"applied": applied, "skipped": skipped},
        )
    finally:
        if owns_conn:
            _close_quietly(conn)


def pg_vector_search(
    conn_or_engine: Any,
    *,
    table: str,
    vector: Sequence[float],
    embedding_column: str = "embedding",
    select_columns: Sequence[str] = ("id",),
    where_sql: str = "",
    params: Sequence[Any] = (),
    limit: int = 10,
    expected_dims: int = DEFAULT_EMBED_DIMS,
) -> dict[str, Any]:
    """
    Execute a SQL-injection-guarded pgvector cosine distance (`<=>`) search via DB-API2 cursor,
    mapping `cursor.description` columns to dicts inside an INV-LEGO-01 envelope.
    """
    safe_table = assert_safe_pg_identifier(table, "table")
    safe_emb_col = assert_safe_pg_identifier(embedding_column, "embedding_column")

    if (
        isinstance(select_columns, (str, bytes))
        or not isinstance(select_columns, Sequence)
        or len(select_columns) == 0
    ):
        raise ValueError("[pg.vector_search] select_columns must be a non-empty sequence of column names.")
    safe_cols = [assert_safe_pg_identifier(col, "select_column") for col in select_columns]

    if isinstance(params, (str, bytes)) or not isinstance(params, Sequence):
        raise ValueError("[pg.vector_search] params must be a sequence of query parameter values.")
    param_tuple = tuple(params)

    cleaned_where = _sanitize_where_sql(where_sql, expected_param_count=len(param_tuple))

    if isinstance(limit, bool):
        raise ValueError("[pg.vector_search] limit must be an integer, got bool.")
    safe_limit = max(1, min(200, int(limit)))
    vec_literal = format_pgvector_literal(vector, expected_dims)

    cols_sql = ", ".join(safe_cols)
    where_clause = f" WHERE ({cleaned_where})" if cleaned_where else ""
    sql = (
        f"SELECT {cols_sql}, 1 - ({safe_emb_col} <=> %s::vector) AS similarity "
        f"FROM {safe_table}{where_clause} "
        f"ORDER BY {safe_emb_col} <=> %s::vector ASC "
        f"LIMIT %s"
    )
    bound_params = (vec_literal, *param_tuple, vec_literal, safe_limit)

    conn, owns_conn = _acquire_dbapi_connection(conn_or_engine, "pg.vector_search")
    try:
        cur = conn.cursor()
        try:
            cur.execute(sql, bound_params)
            raw_rows = cur.fetchall() or []
            description = getattr(cur, "description", None)
        finally:
            _close_quietly(cur)
    finally:
        if owns_conn:
            _close_quietly(conn)

    if description:
        col_names = [
            str(col[0] if isinstance(col, (tuple, list)) else getattr(col, "name", col[0]))
            for col in description
        ]
    else:
        col_names = [*safe_cols, "similarity"]

    rows: list[dict[str, Any]] = [
        dict(row) if isinstance(row, Mapping) else dict(zip(col_names, row, strict=False))
        for row in raw_rows
    ]

    return ok_envelope(
        "pg.vector_search",
        f"Retrieved {len(rows)} vector match(es)",
        {"rows": rows},
    )


DEFAULT_ALLOWED_PG_FUNCTIONS: frozenset[str] = frozenset(
    {
        "pg_typeof",
        "pg_column_size",
        "pg_size_pretty",
    }
)

_FORBIDDEN_READONLY_KEYWORDS_RE = re.compile(
    r"(?<![\w$])(?:"
    r"INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|COPY|INTO|"
    r"CALL|DO|EXEC|EXECUTE|PREPARE|DEALLOCATE|SET|RESET|LOCK|VACUUM|REINDEX|"
    r"CHECKPOINT|DISCARD|LISTEN|UNLISTEN|NOTIFY|PRAGMA|ATTACH|DETACH|"
    r"TABLE|ANALYZE|BEGIN|START|COMMIT|ROLLBACK|ABORT|SAVEPOINT|RELEASE|"
    r"DECLARE|MOVE|CLOSE|REASSIGN"
    r")(?![\w$])",
    re.IGNORECASE,
)
_FORBIDDEN_READONLY_ADMIN_CLAUSE_RE = re.compile(
    r"(?<![\w$])(?:"
    r"COMMENT\s+ON|REFRESH\s+MATERIALIZED|SECURITY\s+(?:LABEL|DEFINER|INVOKER)|"
    r"CLUSTER\s+(?:VERBOSE\s+)?[A-Za-z_\"]|LOAD\s+'"
    r")",
    re.IGNORECASE,
)
_FORBIDDEN_READONLY_LOCK_CLAUSE_RE = re.compile(
    r"(?<![\w$])FOR\s+(?:(?:NO\s+KEY\s+)?UPDATE|(?:KEY\s+)?SHARE)(?![\w$])",
    re.IGNORECASE,
)
_FORBIDDEN_READONLY_FUNCTIONS: frozenset[str] = frozenset(
    {
        "currval",
        "lastval",
        "nextval",
        "setval",
        "set_config",
        "ts_stat",
        "brin_summarize_new_values",
        "brin_summarize_range",
        "brin_desummarize_range",
        "gin_clean_pending_list",
        "xmltable",
        "xpath",
        "xpath_exists",
        "query_to_xml",
        "query_to_xmlschema",
        "query_to_xml_and_xmlschema",
        "cursor_to_xml",
        "cursor_to_xmlschema",
        "table_to_xml",
        "table_to_xmlschema",
        "table_to_xml_and_xmlschema",
        "schema_to_xml",
        "schema_to_xmlschema",
        "schema_to_xml_and_xmlschema",
        "database_to_xml",
        "database_to_xmlschema",
        "database_to_xml_and_xmlschema",
    }
)
_FORBIDDEN_READONLY_FUNCTION_PREFIXES: tuple[str, ...] = ("pg_", "dblink", "lo_")
_READONLY_LEAD_KEYWORDS: frozenset[str] = frozenset({"SELECT", "WITH", "VALUES"})
_SQL_CLAUSE_STOP_WORDS: frozenset[str] = frozenset(
    {
        "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "FETCH",
        "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "OUTER",
        "ON", "USING", "UNION", "INTERSECT", "EXCEPT", "WINDOW", "FOR", "AS",
        "LATERAL", "ONLY", "TABLESAMPLE",
    }
)
_NON_TABLE_FROM_CALLERS: frozenset[str] = frozenset(
    {"EXTRACT", "SUBSTRING", "TRIM", "OVERLAY", "POSITION"}
)
_PG_PARAM_RE = re.compile(r"\$([1-9]\d*)(?![\w$])")


def _is_sql_ident_char(ch: str) -> bool:
    return bool(ch) and (ch.isalnum() or ch in ("_", "$"))


def _lex_read_only_sql(trimmed: str, *, max_param_index: int | None = None) -> tuple[str, list[dict[str, Any]]]:
    in_single_quote = False
    in_double_quote = False
    double_quote_buf: list[str] = []
    paren_depth = 0
    stripped_parts: list[str] = []
    tokens: list[dict[str, Any]] = []
    i = 0
    n = len(trimmed)

    while i < n:
        ch = trimmed[i]
        nxt = trimmed[i + 1] if i + 1 < n else ""

        if in_single_quote:
            if ch == "\\":
                raise ValueError("[pg.read_only_sql] Backslash escapes inside string literals are disallowed.")
            if ch == "'" and nxt == "'":
                i += 2
                continue
            if ch == "'":
                in_single_quote = False
            i += 1
            continue

        if in_double_quote:
            if ch == '"' and nxt == '"':
                double_quote_buf.append('"')
                i += 2
                continue
            if ch == '"':
                in_double_quote = False
                tokens.append(
                    {"type": "ident", "value": "".join(double_quote_buf), "quoted": True, "depth": paren_depth}
                )
                double_quote_buf.clear()
                stripped_parts.append(" _qident_ ")
                i += 1
                continue
            double_quote_buf.append(ch)
            i += 1
            continue

        if ch in (";", "\\") or (ch == "-" and nxt == "-") or (ch == "/" and nxt == "*") or (ch == "*" and nxt == "/"):
            raise ValueError("[pg.read_only_sql] Multi-statement semicolons, backslashes, and SQL comments are disallowed.")

        if ch == "$":
            prev = trimmed[i - 1] if i > 0 else ""
            if _is_sql_ident_char(prev):
                raise ValueError("[pg.read_only_sql] Dollar-quoted strings and dollar-identifiers are disallowed.")
            match = _PG_PARAM_RE.match(trimmed, i)
            if not match:
                raise ValueError("[pg.read_only_sql] Dollar-quoting or invalid $N parameter is disallowed.")
            digits = match.group(1)
            idx = int(digits)
            if idx < 1 or idx > 65535:
                raise ValueError(f"[pg.read_only_sql] SQL parameter index ${digits} out of valid range ($1..$65535).")
            if max_param_index is not None and idx > max_param_index:
                raise ValueError(
                    f"[pg.read_only_sql] Out-of-range SQL parameter ${idx} (only {max_param_index} param(s) supplied)."
                )
            tokens.append({"type": "param", "value": f"${digits}", "depth": paren_depth})
            stripped_parts.append(f" ${digits} ")
            i += len(digits) + 1
            continue

        if ch == "'":
            prev = trimmed[i - 1] if i > 0 else ""
            if prev and (prev.isalnum() or prev in ("_", "&")):
                raise ValueError("[pg.read_only_sql] Prefixed string literals (e.g. E'...') are disallowed.")
            in_single_quote = True
            tokens.append({"type": "string", "value": "", "depth": paren_depth})
            stripped_parts.append(" ")
            i += 1
            continue

        if ch == '"':
            prev = trimmed[i - 1] if i > 0 else ""
            if prev and (prev.isalnum() or prev in ("_", "&")):
                raise ValueError("[pg.read_only_sql] Prefixed or Unicode-escaped identifiers are disallowed.")
            in_double_quote = True
            double_quote_buf.clear()
            i += 1
            continue

        if ch == "(":
            tokens.append({"type": "punct", "value": "(", "depth": paren_depth})
            paren_depth += 1
            stripped_parts.append(ch)
            i += 1
            continue

        if ch == ")":
            paren_depth -= 1
            if paren_depth < 0:
                raise ValueError("[pg.read_only_sql] Unbalanced parentheses in SQL.")
            tokens.append({"type": "punct", "value": ")", "depth": paren_depth})
            stripped_parts.append(ch)
            i += 1
            continue

        if ch in (",", "."):
            tokens.append({"type": "punct", "value": ch, "depth": paren_depth})
            stripped_parts.append(ch)
            i += 1
            continue

        if ch.isdigit():
            end = i + 1
            while end < n and (trimmed[end].isdigit() or trimmed[end] in (".", "_")):
                end += 1
            num_text = trimmed[i:end]
            tokens.append({"type": "number", "value": num_text, "depth": paren_depth})
            stripped_parts.append(num_text)
            i = end
            continue

        if ch.isalpha() or ch == "_":
            end = i + 1
            while end < n and (trimmed[end].isalnum() or trimmed[end] == "_"):
                end += 1
            word = trimmed[i:end]
            tokens.append({"type": "word", "value": word, "quoted": False, "depth": paren_depth})
            stripped_parts.append(word)
            i = end
            continue

        if not ch.isspace():
            tokens.append({"type": "op", "value": ch, "depth": paren_depth})
        stripped_parts.append(ch)
        i += 1

    if in_single_quote or in_double_quote or paren_depth != 0:
        raise ValueError("[pg.read_only_sql] Unclosed quote or unbalanced parentheses in SQL.")

    return "".join(stripped_parts), tokens


def _skip_balanced_parens(tokens: list[dict[str, Any]], open_idx: int) -> int:
    n = len(tokens)
    if open_idx >= n or tokens[open_idx]["type"] != "punct" or tokens[open_idx]["value"] != "(":
        return open_idx
    open_depth = tokens[open_idx]["depth"]
    cursor = open_idx + 1
    while cursor < n and not (
        tokens[cursor]["type"] == "punct"
        and tokens[cursor]["value"] == ")"
        and tokens[cursor]["depth"] == open_depth
    ):
        cursor += 1
    return cursor + 1 if cursor < n else cursor


def _fold_pg_identifier(tok: dict[str, Any]) -> str:
    return tok["value"] if tok.get("quoted") else tok["value"].lower()


def _read_qualified_table_at(tokens: list[dict[str, Any]], start_idx: int) -> dict[str, Any] | None:
    idx = start_idx
    n = len(tokens)
    unwrapped_only = False
    if idx < n and tokens[idx]["type"] == "word" and tokens[idx]["value"].upper() == "ONLY":
        idx += 1
        if idx < n and tokens[idx]["type"] == "punct" and tokens[idx]["value"] == "(":
            unwrapped_only = True
            idx += 1
    if idx >= n or tokens[idx]["type"] not in ("word", "ident"):
        return None
    first = tokens[idx]
    if not first.get("quoted") and first["value"].upper() in _SQL_CLAUSE_STOP_WORDS:
        return None
    folded_parts = [_fold_pg_identifier(first)]
    lower_parts = [first["value"].lower()]
    idx += 1
    while (
        idx + 1 < n
        and tokens[idx]["type"] == "punct"
        and tokens[idx]["value"] == "."
        and tokens[idx + 1]["type"] in ("word", "ident")
    ):
        folded_parts.append(_fold_pg_identifier(tokens[idx + 1]))
        lower_parts.append(tokens[idx + 1]["value"].lower())
        idx += 2

    if not unwrapped_only and idx < n and tokens[idx]["type"] == "punct" and tokens[idx]["value"] == "(":
        next_idx = _skip_balanced_parens(tokens, idx)
        if (
            next_idx + 1 < n
            and tokens[next_idx]["type"] == "word"
            and tokens[next_idx]["value"].upper() == "WITH"
            and tokens[next_idx + 1]["type"] == "word"
            and tokens[next_idx + 1]["value"].upper() == "ORDINALITY"
        ):
            next_idx += 2
        return {"is_function": True, "next_idx": next_idx}

    if unwrapped_only and idx < n and tokens[idx]["type"] == "punct" and tokens[idx]["value"] == ")":
        idx += 1

    # PostgreSQL inheritance wildcard: `FROM table_name *`
    if idx < n and tokens[idx]["type"] == "op" and tokens[idx]["value"] == "*":
        idx += 1

    return {
        "is_function": False,
        "full_name": ".".join(lower_parts),
        "table_name": lower_parts[-1],
        "folded_table_name": folded_parts[-1],
        "schema_name": lower_parts[-2] if len(lower_parts) >= 2 else None,
        "next_idx": idx,
    }


def _extract_referenced_tables(tokens: list[dict[str, Any]]) -> list[dict[str, Any]]:
    refs: list[dict[str, Any]] = []
    call_stack: list[tuple[str, int]] = []
    cte_scopes_by_depth: dict[int, set[str]] = {}
    pending_cte_activation: dict[int, list[tuple[int, str]]] = {}
    n = len(tokens)

    def add_cte(depth: int, folded_name: str) -> None:
        cte_scopes_by_depth.setdefault(depth, set()).add(folded_name)

    def is_cte_visible(folded_name: str, current_depth: int) -> bool:
        return any(d <= current_depth and folded_name in names for d, names in cte_scopes_by_depth.items())

    def clear_deeper(depth: int) -> None:
        for d in [k for k in cte_scopes_by_depth if k > depth]:
            del cte_scopes_by_depth[d]

    for i, tok in enumerate(tokens):
        if tok["type"] != "word" or tok["value"].upper() != "WITH":
            continue
        next_upper = tokens[i + 1]["value"].upper() if i + 1 < n and tokens[i + 1]["type"] == "word" else ""
        if next_upper in ("TIME", "ORDINALITY", "TIES"):
            continue
        with_depth = tok["depth"]
        cursor = i + 1
        is_recursive = False
        if cursor < n and tokens[cursor]["type"] == "word" and tokens[cursor]["value"].upper() == "RECURSIVE":
            is_recursive = True
            cursor += 1
        while cursor < n and tokens[cursor]["depth"] >= with_depth:
            name_tok = tokens[cursor]
            if name_tok["type"] not in ("word", "ident"):
                break
            cte_name = _fold_pg_identifier(name_tok)
            cursor += 1
            if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                cursor = _skip_balanced_parens(tokens, cursor)
            if cursor >= n or tokens[cursor]["type"] != "word" or tokens[cursor]["value"].upper() != "AS":
                break
            cursor += 1
            if cursor < n and tokens[cursor]["type"] == "word" and tokens[cursor]["value"].upper() == "NOT":
                cursor += 1
            if cursor < n and tokens[cursor]["type"] == "word" and tokens[cursor]["value"].upper() == "MATERIALIZED":
                cursor += 1
            if cursor >= n or tokens[cursor]["type"] != "punct" or tokens[cursor]["value"] != "(":
                break
            body_open_idx = cursor
            after_body_idx = _skip_balanced_parens(tokens, body_open_idx)
            body_close_idx = after_body_idx - 1
            act_idx = body_open_idx if is_recursive else body_close_idx
            pending_cte_activation.setdefault(act_idx, []).append((with_depth, cte_name))
            cursor = after_body_idx
            if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == ",":
                cursor += 1
                continue
            break

    def scan_from_or_join_item(start_idx: int, base_depth: int) -> int | None:
        cursor = start_idx
        if cursor < n and tokens[cursor]["type"] == "word" and tokens[cursor]["value"].upper() == "LATERAL":
            cursor += 1
        if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
            inner_idx = cursor + 1
            inner_lead = (
                tokens[inner_idx]["value"].upper()
                if inner_idx < n and tokens[inner_idx]["type"] == "word"
                else ""
            )
            if inner_lead not in ("SELECT", "WITH", "VALUES"):
                scan_from_or_join_item(inner_idx, tokens[cursor]["depth"] + 1)
            cursor = _skip_balanced_parens(tokens, cursor)
        else:
            parsed = _read_qualified_table_at(tokens, cursor)
            if parsed is None:
                return None
            if not parsed["is_function"]:
                if not (parsed["schema_name"] is None and is_cte_visible(parsed["folded_table_name"], base_depth)):
                    refs.append(parsed)
            cursor = parsed["next_idx"]

        for _ in range(3):
            if cursor >= n or tokens[cursor]["depth"] != base_depth:
                break
            cur_tok = tokens[cursor]
            if cur_tok["type"] == "word" and cur_tok["value"].upper() == "TABLESAMPLE":
                cursor += 2
                if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                    cursor = _skip_balanced_parens(tokens, cursor)
                if cursor < n and tokens[cursor]["type"] == "word" and tokens[cursor]["value"].upper() == "REPEATABLE":
                    cursor += 1
                    if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                        cursor = _skip_balanced_parens(tokens, cursor)
                continue
            if cur_tok["type"] == "word" and cur_tok["value"].upper() == "AS":
                cursor += 1
                if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                    cursor = _skip_balanced_parens(tokens, cursor)
                elif cursor < n and tokens[cursor]["type"] in ("word", "ident"):
                    cursor += 1
                    if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                        cursor = _skip_balanced_parens(tokens, cursor)
                continue
            if cur_tok["type"] in ("word", "ident") and not (
                cur_tok["type"] == "word" and cur_tok["value"].upper() in _SQL_CLAUSE_STOP_WORDS
            ):
                cursor += 1
                if cursor < n and tokens[cursor]["type"] == "punct" and tokens[cursor]["value"] == "(":
                    cursor = _skip_balanced_parens(tokens, cursor)
                continue
            break

        return cursor

    for i, tok in enumerate(tokens):
        if tok["type"] == "punct" and tok["value"] == "(":
            prev = tokens[i - 1] if i > 0 else None
            caller = prev["value"].upper() if prev and prev["type"] in ("word", "ident") else ""
            call_stack.append((caller, tok["depth"]))
            for d, name in pending_cte_activation.get(i, ()):
                add_cte(d, name)
            continue
        if tok["type"] == "punct" and tok["value"] == ")":
            if call_stack:
                call_stack.pop()
            clear_deeper(tok["depth"])
            for d, name in pending_cte_activation.get(i, ()):
                add_cte(d, name)
            continue

        if tok["type"] != "word":
            continue
        kw = tok["value"].upper()
        if kw not in ("FROM", "JOIN"):
            continue

        if kw == "FROM" and call_stack:
            top_caller, top_depth = call_stack[-1]
            if top_caller in _NON_TABLE_FROM_CALLERS and tok["depth"] == top_depth + 1:
                continue

        base_depth = tok["depth"]
        cursor = i + 1
        while cursor < n:
            next_cursor = scan_from_or_join_item(cursor, base_depth)
            if next_cursor is None:
                break
            cursor = next_cursor

            if (
                kw == "FROM"
                and cursor < n
                and tokens[cursor]["type"] == "punct"
                and tokens[cursor]["value"] == ","
                and tokens[cursor]["depth"] == base_depth
            ):
                cursor += 1
                continue
            break

    return refs


def _normalize_table_identifier(raw_entry: Any) -> str:
    clean = str(raw_entry or "").strip()
    if not clean:
        return ""
    return ".".join(
        seg.strip().strip('"').lower()
        for seg in clean.split(".")
        if seg.strip().strip('"')
    )


_LIMIT_TERMINATING_WORDS: frozenset[str] = frozenset({"OFFSET", "FETCH", "FOR", "UNION", "INTERSECT", "EXCEPT"})


def _inspect_top_level_limit(tokens: list[dict[str, Any]]) -> tuple[str | None, int | None]:
    n = len(tokens)
    for i, tok in enumerate(tokens):
        if tok["type"] != "word" or tok["depth"] != 0:
            continue
        upper = tok["value"].upper()
        prev = tokens[i - 1] if i > 0 else None
        if prev and (
            (prev["type"] == "word" and prev["value"].upper() == "AS")
            or (prev["type"] == "punct" and prev["value"] == ".")
        ):
            continue
        if upper == "LIMIT":
            nxt = tokens[i + 1] if i + 1 < n else None
            after = tokens[i + 2] if i + 2 < n else None
            cleanly_terminated = after is None or (
                after["type"] == "word" and after["value"].upper() in _LIMIT_TERMINATING_WORDS
            )
            if nxt and nxt["type"] == "number" and nxt["value"].isdigit() and cleanly_terminated:
                return "limit", int(nxt["value"])
            return "limit", None
        if upper == "FETCH":
            nxt = tokens[i + 1] if i + 1 < n else None
            if nxt and nxt["type"] == "word" and nxt["value"].upper() in ("FIRST", "NEXT"):
                cnt = tokens[i + 2] if i + 2 < n else None
                row_tok = tokens[i + 3] if i + 3 < n else None
                mode_tok = tokens[i + 4] if i + 4 < n else None
                row_word = row_tok["value"].upper() if row_tok and row_tok["type"] == "word" else ""
                mode_word = mode_tok["value"].upper() if mode_tok and mode_tok["type"] == "word" else ""
                if (
                    cnt
                    and cnt["type"] == "number"
                    and cnt["value"].isdigit()
                    and row_word in ("ROW", "ROWS")
                    and mode_word == "ONLY"
                ):
                    return "fetch", int(cnt["value"])
                return "fetch", None
    return None, None


def assert_safe_read_only_sql(
    sql: str,
    *,
    allowed_tables: Sequence[str] | set[str] | frozenset[str] | None = None,
    max_rows: int | None = None,
    require_select_or_with: bool = True,
    allowed_pg_functions: Sequence[str] | set[str] | frozenset[str] | None = None,
    default_schema: str | None = "public",
    max_param_index: int | None = None,
) -> str:
    """
    Validate that *sql* is a single read-only `SELECT`/`WITH` statement free of CTE-embedded DML,
    row locks, multi-statements, comments, dollar-quoting, and read-only-bypassing PostgreSQL
    functions (`pg_*`, `dblink*`, `lo_*`, `ts_stat`, `brin_*`, `gin_*`, `setval`, `set_config`,
    `query_to_xml*`, `xmltable`/`xpath*`), with lexical CTE-scoped `allowed_tables` allow-listing
    and hard outer `LIMIT` enforcement.
    """
    if not isinstance(sql, str):
        raise ValueError(f"[pg.read_only_sql] SQL must be a string, got {type(sql).__name__}.")
    if "\x00" in sql:
        raise ValueError("[pg.read_only_sql] Null byte disallowed in SQL.")

    trimmed = re.sub(r";\s*$", "", sql.strip()).strip()
    if not trimmed:
        raise ValueError("[pg.read_only_sql] SQL must be a non-empty SELECT or WITH query.")

    stripped, tokens = _lex_read_only_sql(trimmed, max_param_index=max_param_index)

    first = tokens[0] if tokens else None
    lead = first["value"].upper() if first and first["type"] == "word" else ""
    if require_select_or_with:
        if lead not in ("SELECT", "WITH"):
            raise ValueError(
                f'[pg.read_only_sql] Only SELECT or WITH read-only statements are allowed (got "{first["value"] if first else ""}").'
            )
    elif lead not in _READONLY_LEAD_KEYWORDS:
        raise ValueError(
            f'[pg.read_only_sql] Statement must begin with a read-only keyword (SELECT, WITH, VALUES; got "{first["value"] if first else ""}").'
        )

    kw_match = _FORBIDDEN_READONLY_KEYWORDS_RE.search(stripped)
    if kw_match:
        raise ValueError(
            f'[pg.read_only_sql] Disallowed mutating or administrative SQL keyword: "{kw_match.group(0)}".'
        )

    admin_match = _FORBIDDEN_READONLY_ADMIN_CLAUSE_RE.search(stripped)
    if admin_match:
        raise ValueError(
            f'[pg.read_only_sql] Disallowed administrative SQL clause: "{admin_match.group(0)}".'
        )

    if _FORBIDDEN_READONLY_LOCK_CLAUSE_RE.search(stripped):
        raise ValueError("[pg.read_only_sql] Row-locking clauses (FOR UPDATE / FOR SHARE) are disallowed.")

    allowed_pg = set(DEFAULT_ALLOWED_PG_FUNCTIONS)
    if allowed_pg_functions is not None:
        if isinstance(allowed_pg_functions, (str, bytes)):
            raise TypeError("[pg.read_only_sql] allowed_pg_functions must be a sequence or set of strings, not str/bytes.")
        for fn in allowed_pg_functions:
            if isinstance(fn, str) and fn.strip():
                allowed_pg.add(fn.strip().lower())

    for idx in range(len(tokens) - 1):
        tok = tokens[idx]
        nxt = tokens[idx + 1]
        if tok["type"] in ("word", "ident") and nxt["type"] == "punct" and nxt["value"] == "(":
            fn_name = tok["value"].lower()
            is_forbidden = fn_name in _FORBIDDEN_READONLY_FUNCTIONS or (
                fn_name.startswith(_FORBIDDEN_READONLY_FUNCTION_PREFIXES) and fn_name not in allowed_pg
            )
            if is_forbidden:
                raise ValueError(
                    f'[pg.read_only_sql] Disallowed SQL function "{tok["value"]}" (can bypass read-only transactions).'
                )

    if allowed_tables is not None:
        if isinstance(allowed_tables, (str, bytes)):
            raise TypeError("[pg.read_only_sql] allowed_tables must be a sequence or set of table names, not str/bytes.")
        clean_default_schema = (
            default_schema.strip().strip('"').lower()
            if isinstance(default_schema, str) and default_schema.strip()
            else None
        )
        exact_allowed: set[str] = set()
        default_schema_unqualified: set[str] = set()
        bare_allowed: set[str] = set()
        for raw_entry in allowed_tables:
            clean = _normalize_table_identifier(raw_entry)
            if not clean:
                continue
            exact_allowed.add(clean)
            if "." in clean:
                parts = clean.split(".")
                entry_schema = ".".join(parts[:-1])
                entry_table = parts[-1]
                if clean_default_schema and entry_schema == clean_default_schema:
                    default_schema_unqualified.add(entry_table)
            else:
                bare_allowed.add(clean)

        referenced = _extract_referenced_tables(tokens)
        unapproved: list[str] = []
        for ref in referenced:
            if ref["schema_name"]:
                permitted = ref["full_name"] in exact_allowed or (
                    bool(clean_default_schema)
                    and ref["schema_name"] == clean_default_schema
                    and ref["table_name"] in bare_allowed
                )
            else:
                permitted = (
                    ref["table_name"] in exact_allowed
                    or ref["table_name"] in default_schema_unqualified
                )
            if not permitted and ref["full_name"] not in unapproved:
                unapproved.append(ref["full_name"])
        if unapproved:
            raise ValueError(
                f"[pg.read_only_sql] Unretrieved or disallowed table(s) referenced: {', '.join(unapproved)}."
            )

    if max_rows is not None:
        if isinstance(max_rows, bool) or not isinstance(max_rows, int) or max_rows <= 0:
            raise ValueError(f"[pg.read_only_sql] max_rows must be a positive int, got {max_rows!r}.")
        limit_kind, limit_val = _inspect_top_level_limit(tokens)
        if limit_kind is None:
            return f"{trimmed} LIMIT {max_rows}"
        if limit_val is None or limit_val > max_rows:
            return f"SELECT * FROM ({trimmed}) AS _ro_cap LIMIT {max_rows}"

    return trimmed


def execute_read_only_sql(
    conn_or_engine: Any,
    sql: str,
    *,
    params: Sequence[Any] = (),
    allowed_tables: Sequence[str] | set[str] | frozenset[str] | None = None,
    max_rows: int | None = 100,
    timeout_ms: int = 30000,
    allowed_pg_functions: Sequence[str] | set[str] | frozenset[str] | None = None,
    default_schema: str | None = "public",
    enforce_pg_session: bool = True,
) -> dict[str, Any]:
    """
    Execute a validated read-only SQL query under `SET TRANSACTION READ ONLY` and
    `SET LOCAL statement_timeout`, wrapping in `LIMIT (max_rows + 1)` so `truncated`
    is accurate and rolling back unconditionally in `finally`.
    """
    if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or timeout_ms <= 0:
        raise ValueError(f"[pg.read_only_query] timeout_ms must be a positive int, got {timeout_ms!r}.")
    if isinstance(params, (str, bytes)) or not isinstance(params, Sequence):
        raise TypeError("[pg.read_only_query] params must be a sequence (not str/bytes).")

    base_safe_sql = assert_safe_read_only_sql(
        sql,
        allowed_tables=allowed_tables,
        max_rows=None,
        allowed_pg_functions=allowed_pg_functions,
        default_schema=default_schema,
    )
    reported_sql = (
        assert_safe_read_only_sql(
            sql,
            allowed_tables=allowed_tables,
            max_rows=max_rows,
            allowed_pg_functions=allowed_pg_functions,
            default_schema=default_schema,
        )
        if max_rows is not None
        else base_safe_sql
    )
    exec_sql = (
        f"SELECT * FROM ({base_safe_sql}) AS _ro_cap LIMIT {max_rows + 1}"
        if max_rows is not None
        else base_safe_sql
    )
    param_tuple = tuple(params) if params else ()

    conn, owns_conn = _acquire_dbapi_connection(conn_or_engine, "pg.read_only_query")
    rollback_fn = getattr(conn, "rollback", None)
    try:
        cur = conn.cursor()
        try:
            if enforce_pg_session:
                cur.execute("SET TRANSACTION READ ONLY")
                cur.execute(f"SET LOCAL statement_timeout = {timeout_ms}")
            if param_tuple:
                cur.execute(exec_sql, param_tuple)
            else:
                cur.execute(exec_sql)
            raw_rows = cur.fetchall() or []
            description = getattr(cur, "description", None)
        finally:
            _close_quietly(cur)
    finally:
        if callable(rollback_fn):
            with contextlib.suppress(Exception):
                rollback_fn()
        if owns_conn:
            _close_quietly(conn)

    if description:
        col_names = [
            str(col[0] if isinstance(col, (tuple, list)) else getattr(col, "name", col[0]))
            for col in description
        ]
        if len(set(col_names)) != len(col_names):
            seen_cols: set[str] = set()
            dup_cols: list[str] = []
            for col_name in col_names:
                if col_name in seen_cols and col_name not in dup_cols:
                    dup_cols.append(col_name)
                seen_cols.add(col_name)
            raise ValueError(
                f"[pg.read_only_query] Duplicate column names in query result: {', '.join(dup_cols)}. Use explicit column aliases."
            )
    else:
        col_names = []

    mapped: list[dict[str, Any]] = [
        dict(row)
        if isinstance(row, Mapping)
        else (dict(zip(col_names, row, strict=False)) if col_names else {"values": list(row)})
        for row in raw_rows
    ]
    truncated = max_rows is not None and len(mapped) > max_rows
    rows = mapped[:max_rows] if truncated and max_rows is not None else mapped

    return ok_envelope(
        "pg.read_only_query",
        f"Executed read-only query ({len(rows)} row(s))",
        {
            "sql": reported_sql,
            "rows": rows,
            "row_count": len(rows),
            "truncated": truncated,
        },
    )
