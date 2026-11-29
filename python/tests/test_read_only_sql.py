"""Unit tests for Pattern #1: Hardened Read-Only SQL Gate in krusch_toolkit.pg + Carbon audit regressions."""

from __future__ import annotations

import pytest

import krusch_toolkit
from krusch_toolkit.pg import (
    DEFAULT_ALLOWED_PG_FUNCTIONS,
    assert_safe_read_only_sql,
    execute_read_only_sql,
)


def test_root_exports_read_only_sql_gate() -> None:
    assert hasattr(krusch_toolkit, "DEFAULT_ALLOWED_PG_FUNCTIONS")
    assert hasattr(krusch_toolkit, "assert_safe_read_only_sql")
    assert hasattr(krusch_toolkit, "execute_read_only_sql")
    assert "pg_typeof" in DEFAULT_ALLOWED_PG_FUNCTIONS


def test_accepts_clean_select_replace_comment_col_and_auto_limit() -> None:
    sql = """
        WITH recent AS (
            SELECT id, customer_id, REPLACE(comment, 'a', 'b') AS clean_comment,
                   EXTRACT(YEAR FROM created_at) AS yr
            FROM sales.orders
            WHERE status = 'SHIPPED' AND pg_version_num = ($1)
        )
        SELECT r.yr, COUNT(*) AS n, pg_typeof(r.id) AS id_type
        FROM recent r
        JOIN sales.customers c ON c.id = r.customer_id
        GROUP BY r.yr;
    """
    safe = assert_safe_read_only_sql(
        sql,
        allowed_tables=['"sales"."orders"', "sales.customers"],
        max_rows=50,
        max_param_index=1,
    )
    assert safe.endswith("LIMIT 50")
    assert ";" not in safe

    # Existing top-level LIMIT <= max_rows is preserved; LIMIT ALL / huge LIMIT / AS fetch handled properly
    assert (
        assert_safe_read_only_sql(
            "SELECT id FROM sales.orders LIMIT 10",
            allowed_tables=["sales.orders"],
            max_rows=50,
        )
        == "SELECT id FROM sales.orders LIMIT 10"
    )
    assert (
        assert_safe_read_only_sql(
            "SELECT id FROM sales.orders LIMIT ALL",
            allowed_tables=["sales.orders"],
            max_rows=10,
        )
        == "SELECT * FROM (SELECT id FROM sales.orders LIMIT ALL) AS _ro_cap LIMIT 10"
    )
    assert (
        assert_safe_read_only_sql(
            "SELECT id AS fetch FROM sales.orders",
            allowed_tables=["sales.orders"],
            max_rows=10,
        )
        == "SELECT id AS fetch FROM sales.orders LIMIT 10"
    )


@pytest.mark.parametrize(
    "sql",
    [
        "WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d",
        "WITH u AS (UPDATE orders SET total = 0 RETURNING *) SELECT * FROM u",
        "SELECT * INTO temp_orders FROM orders",
        "SELECT * FROM orders FOR UPDATE",
        "SELECT * FROM orders FOR SHARE",
        "SELECT 1; DROP TABLE orders",
        "SELECT * FROM orders -- comment",
        "SELECT * FROM orders /* comment */",
        "SELECT $$secret$$ FROM orders",
        "SELECT E'escaped' FROM orders",
        "SELECT 'back\\slash' FROM orders",
        "SELECT 1 \\ FROM orders",
        "DROP TABLE orders",
        "SELECT * FROM (TABLE orders) s",
        "COMMENT ON TABLE orders IS 'x'",
        "REFRESH MATERIALIZED VIEW mv_orders",
        "SELECT pg_read_file('/etc/passwd')",
        'SELECT "pg_advisory_lock"(1)',
        "SELECT pg_catalog.pg_terminate_backend(1)",
        "SELECT dblink_exec('conn', 'DELETE FROM orders')",
        "SELECT lo_import('/etc/passwd')",
        "SELECT setval('seq', 99)",
        "SELECT set_config('search_path', 'evil', false)",
        "SELECT query_to_xml('DELETE FROM orders', true, true, '')",
        "SELECT * FROM ts_stat('SELECT to_tsvector(x) FROM other_table')",
        "SELECT brin_summarize_new_values('idx')",
        "SELECT gin_clean_pending_list('idx')",
        "SELECT xpath('/a', '<a/>'::xml)",
        "SELECT * FROM xmltable('/a' PASSING '<a/>'::xml COLUMNS x text)",
    ],
)
def test_blocks_mutating_and_bypass_sql(sql: str) -> None:
    with pytest.raises(ValueError, match=r"\[pg\.read_only_sql\]"):
        assert_safe_read_only_sql(sql)


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1 FROM (SELECT 1 AS position) x WHERE x.position = (SELECT count(*) FROM other_table)",
        "SELECT * FROM generate_series(1, 1), other_table",
        "SELECT * FROM ONLY (other_table)",
        "SELECT * FROM (SELECT 1) AS t(a), other_table",
        "SELECT * FROM allowed_items TABLESAMPLE SYSTEM (50), other_table",
        "WITH other_table AS (SELECT * FROM other_table) SELECT * FROM other_table",
        "SELECT (WITH other_table AS (SELECT 1) SELECT * FROM other_table), * FROM other_table",
        "SELECT * FROM sales.orders, hr.salaries",
        "SELECT * FROM archive.orders",
        "SELECT * FROM orders",
        # Phase 4 re-audit regressions
        "SELECT * FROM (secret_table CROSS JOIN allowed_items)",
        'WITH "Secret_Table" AS (SELECT 1) SELECT * FROM secret_table',
        "SELECT * FROM allowed_items AS a TABLESAMPLE SYSTEM (100), secret_table",
        "SELECT * FROM allowed_items *, secret_table",
        "SELECT * FROM json_to_record('{}') AS (a int), secret_table",
    ],
)
def test_blocks_allowed_tables_bypasses(sql: str) -> None:
    with pytest.raises(ValueError, match=r"Unretrieved or disallowed table"):
        assert_safe_read_only_sql(sql, allowed_tables=["allowed_items", "sales.orders"])


def test_wraps_limit_expressions_and_fetch_with_ties() -> None:
    assert (
        assert_safe_read_only_sql(
            "SELECT * FROM sales.orders LIMIT 1 + 999999",
            allowed_tables=["sales.orders"],
            max_rows=10,
        )
        == "SELECT * FROM (SELECT * FROM sales.orders LIMIT 1 + 999999) AS _ro_cap LIMIT 10"
    )
    assert (
        assert_safe_read_only_sql(
            "SELECT * FROM sales.orders ORDER BY 1 FETCH FIRST 1 ROWS WITH TIES",
            allowed_tables=["sales.orders"],
            max_rows=10,
        )
        == "SELECT * FROM (SELECT * FROM sales.orders ORDER BY 1 FETCH FIRST 1 ROWS WITH TIES) AS _ro_cap LIMIT 10"
    )
    assert (
        assert_safe_read_only_sql(
            "SELECT * FROM sales.orders ORDER BY 1 FETCH FIRST 5 ROWS ONLY",
            allowed_tables=["sales.orders"],
            max_rows=10,
        )
        == "SELECT * FROM sales.orders ORDER BY 1 FETCH FIRST 5 ROWS ONLY"
    )


def test_blocks_string_iterables_and_tx_control_verbs() -> None:
    with pytest.raises(TypeError):
        assert_safe_read_only_sql("SELECT * FROM users", allowed_tables="users")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        assert_safe_read_only_sql("SELECT 1", allowed_pg_functions="pg_typeof")  # type: ignore[arg-type]
    for verb in ("ANALYZE orders", "COMMIT", "ROLLBACK"):
        with pytest.raises(ValueError, match=r"\[pg\.read_only_sql\]"):
            assert_safe_read_only_sql(verb, require_select_or_with=False)


def test_execute_read_only_sql_enforces_tx_timeout_truncation_and_rollback_on_error() -> None:
    executed: list[tuple[str, tuple | None]] = []

    class FakeCursor:
        description = (("id",), ("name",))

        def execute(self, sql: str, params=None) -> None:
            executed.append((sql, params))
            if "FAIL_NOW" in sql:
                raise RuntimeError("boom")

        def fetchall(self):
            return [(1, "a"), (2, "b"), (3, "c")]

        def close(self) -> None:
            pass

    class FakeConn:
        rolled_back = False

        def cursor(self) -> FakeCursor:
            return FakeCursor()

        def rollback(self) -> None:
            self.rolled_back = True

    conn = FakeConn()
    res = execute_read_only_sql(
        conn,
        "SELECT id, name FROM sales.orders WHERE id > %s",
        params=(0,),
        allowed_tables=["sales.orders"],
        max_rows=2,
        timeout_ms=5000,
    )

    assert res["ok"] is True
    assert res["tool"] == "pg.read_only_query"
    assert executed[0] == ("SET TRANSACTION READ ONLY", None)
    assert executed[1] == ("SET LOCAL statement_timeout = 5000", None)
    assert executed[2] == (
        "SELECT * FROM (SELECT id, name FROM sales.orders WHERE id > %s) AS _ro_cap LIMIT 3",
        (0,),
    )
    assert res["data"]["sql"] == "SELECT id, name FROM sales.orders WHERE id > %s LIMIT 2"
    assert res["data"]["row_count"] == 2
    assert res["data"]["truncated"] is True
    assert res["data"]["rows"] == [{"id": 1, "name": "a"}, {"id": 2, "name": "b"}]
    assert conn.rolled_back is True

    # Rollback MUST still run even when query raises
    failing_conn = FakeConn()
    with pytest.raises(RuntimeError, match="boom"):
        execute_read_only_sql(failing_conn, "SELECT 'FAIL_NOW'", max_rows=5)
    assert failing_conn.rolled_back is True

    # Rejects bare string params
    with pytest.raises(TypeError):
        execute_read_only_sql(FakeConn(), "SELECT 1", params="abc")
