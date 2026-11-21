# `krusch_toolkit` (`v1.6.0`) - Python Shared Lego Suite

Zero-boilerplate Python 3.11+ / 3.12 runtime brick library (`INV-LEGO-01..36`), providing standardized FastAPI, async HTTP/SSRF, Streamlit, SQLAlchemy WAL, MCP stdio, PostgreSQL `pgvector`, schema validation, safe YAML 1.2, upload verification, and `Raw-RAG` primitives across Python services.

## Exported Modules (`krusch_toolkit.*`)

| Module | Core Exports | Purpose |
| :--- | :--- | :--- |
| `fastapi_app` | `create_fastapi_app`, `ok_envelope`, `error_envelope`, `sse_event_response` | FastAPI server shell (`/health`, `/doctor`, bounded body guard, SSE) |
| `http_client` | `HttpCircuitBreaker`, `request_json`, `async_request_json` | DNS-pinned SSRF-safe HTTP client with single-flight `HALF_OPEN` circuit breaker |
| `streamlit_ui` | `render_sovereign_rag_shell`, `format_citation_badges_html` | Air-gapped, XSS-hardened Streamlit RAG workbench |
| `yaml_loader` | `load_safe_yaml_pack` | `_SovereignSafeLoader` blocking arbitrary tags/alias bombs with SHA-256 verification |
| `db_async` / `pg` / `db` | `create_managed_async_engine`, `async_session_scope`, `apply_sqlite_wal_pragmas` | Async/sync SQLAlchemy & PostgreSQL `pgvector` connection management |
| `mcp` | `define_mcp_tool`, `create_mcp_server` | Stdio MCP server with 4-boolean tool annotations and structured envelopes |
| `security` / `upload` / `schema` | `validate_outbound_url`, `read_bounded_upload`, `validate_json_schema` | SSRF guards, MIME-verified bounded uploads, and JSON Schema validation |
| `ai` / `embeddings` / `raw_rag` | `chat`, `chat_json`, `embed`, `embed_batch`, `chunk_conversation_windows` | Multi-provider LLM/embedding client (`snowflake-arctic-embed2`) & `256/32` `Raw-RAG` |

## Verification

```bash
pytest -q
ruff check .
```
