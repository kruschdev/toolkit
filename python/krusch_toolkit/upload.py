"""
Bounded File Upload, Filename Sanitizer & Magic-Byte MIME Guard Lego Bricks (`INV-LEGO-01`, `INV-LEGO-18`, `INV-LEGO-20`).

Imports cleanly in bare Python 3.11+ stdlib without FastAPI or Starlette installed while supporting
async `UploadFile`, sync file-like streams, async byte iterables, and raw `bytes`/`bytearray`.
"""

from __future__ import annotations

import calendar
import inspect
import math
import re
import struct
import unicodedata
import zlib
from collections.abc import AsyncIterable, Iterable, Sequence
from types import MappingProxyType
from typing import Any

from krusch_toolkit.fastapi_app import error_envelope, ok_envelope

__all__ = [
    "sanitize_upload_filename",
    "sniff_mime_magic",
    "verify_upload_mime",
    "read_bounded_upload",
    "DEFAULT_SAFE_ZIP_LIMITS",
    "CAPTURE_EXIF_HEAD_BYTES",
    "inspect_safe_zip_archive",
    "read_jpeg_capture_exif",
]

_DEFAULT_FALLBACK_FILENAME = "upload.bin"
_DEFAULT_MAX_FILENAME_LENGTH = 128
_DEFAULT_MAX_UPLOAD_BYTES = 5_242_880  # 5 MiB
_DEFAULT_CHUNK_SIZE = 65_536  # 64 KiB

_WINDOWS_RESERVED_STEMS = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{idx}" for idx in range(1, 10)),
        *(f"LPT{idx}" for idx in range(1, 10)),
    }
)

# Strip NUL, C0/C1 control chars, and Unicode bidirectional override/isolate/mark characters
_CONTROL_AND_BIDI_RE = re.compile(
    r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+"
)
_UNSAFE_FS_CHARS_RE = re.compile(r'[<>:"|?*]+')
_PATH_SPLIT_RE = re.compile(r"[/\\]")

_CANONICAL_MIME_ALIASES: dict[str, str] = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/mp3": "audio/mpeg",
    "audio/x-mp3": "audio/mpeg",
    "audio/mpeg3": "audio/mpeg",
    "application/ogg": "audio/ogg",
    "audio/vorbis": "audio/ogg",
    "application/x-zip-compressed": "application/zip",
    "multipart/x-zip": "application/zip",
}

_MAGIC_VERIFIABLE_MIMES = frozenset(
    {
        "application/pdf",
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "audio/wav",
        "audio/mpeg",
        "audio/ogg",
        "audio/webm",
        "video/webm",
        "application/zip",
    }
)

_MAGIC_VERIFIABLE_FAMILIES = frozenset({"image", "audio", "video"})


def _normalize_mime_token(raw_mime: str | None) -> str:
    if not isinstance(raw_mime, str):
        return ""
    base = raw_mime.split(";", 1)[0].strip().lower()
    return _CANONICAL_MIME_ALIASES.get(base, base)


def _are_mimes_equivalent(declared: str, detected: str) -> bool:
    if not declared or not detected:
        return False
    canon_declared = _normalize_mime_token(declared)
    canon_detected = _normalize_mime_token(detected)
    if canon_declared == canon_detected:
        return True
    return (canon_declared == "audio/webm" and canon_detected == "video/webm") or (
        canon_declared == "video/webm" and canon_detected == "audio/webm"
    )


_WHITESPACE_RUN_RE = re.compile(r"\s+")


def _is_windows_reserved_stem(candidate: str) -> bool:
    trimmed = candidate.rstrip(". \t")
    if not trimmed:
        return False
    first_dot_seg = trimmed.split(".", 1)[0].rstrip(". \t")
    return trimmed.upper() in _WINDOWS_RESERVED_STEMS or first_dot_seg.upper() in _WINDOWS_RESERVED_STEMS


def _neutralize_windows_reserved(candidate: str) -> str:
    if _is_windows_reserved_stem(candidate):
        return f"_{candidate}"
    return candidate


def _sanitize_filename_candidate(raw_candidate: str, effective_max: int) -> str:
    if not isinstance(raw_candidate, str) or not raw_candidate:
        return ""
    basename = _PATH_SPLIT_RE.split(raw_candidate)[-1]
    cleaned = _CONTROL_AND_BIDI_RE.sub("", basename)
    cleaned = _UNSAFE_FS_CHARS_RE.sub("_", cleaned)
    cleaned = cleaned.lstrip(". \t-").rstrip(". \t")
    cleaned = _WHITESPACE_RUN_RE.sub("_", cleaned)
    cleaned = cleaned.lstrip(". \t-").rstrip(". \t")
    if not cleaned:
        return ""

    cleaned = _neutralize_windows_reserved(cleaned)

    if len(cleaned) > effective_max:
        dot_idx = cleaned.rfind(".")
        if 0 < dot_idx < len(cleaned) - 1:
            ext = cleaned[dot_idx:]
            if len(ext) < effective_max:
                stem_budget = effective_max - len(ext)
                stem = cleaned[:stem_budget].rstrip(". \t")
                if stem:
                    if _is_windows_reserved_stem(stem):
                        if stem_budget <= 1:
                            return ""
                        shorter = cleaned[: stem_budget - 1].rstrip(". \t")
                        if not shorter:
                            return ""
                        cleaned = f"_{shorter}{ext}"
                    else:
                        cleaned = f"{stem}{ext}"
                else:
                    cleaned = cleaned[:effective_max].rstrip(". \t")
            else:
                cleaned = cleaned[:effective_max].rstrip(". \t")
        else:
            cleaned = cleaned[:effective_max].rstrip(". \t")

    cleaned = cleaned.lstrip(". \t").rstrip(". \t")
    if not cleaned:
        return ""

    if _is_windows_reserved_stem(cleaned):
        if effective_max < 2:
            return ""
        trimmed_slice = cleaned[: effective_max - 1].rstrip(". \t")
        prefixed = f"_{trimmed_slice}"
        return prefixed if len(prefixed) > 1 and len(prefixed) <= effective_max else ""

    return cleaned


def sanitize_upload_filename(
    raw_filename: str = "",
    *,
    fallback: str = _DEFAULT_FALLBACK_FILENAME,
    max_length: int = _DEFAULT_MAX_FILENAME_LENGTH,
) -> str:
    """
    Sanitize an untrusted upload filename (`INV-LEGO-18`, `INV-LEGO-20`).

    Strips POSIX/Windows directory traversal prefixes (`/` and `\\`), NUL/control/bidi characters,
    leading dots (`.env`, `..`), trailing dots/spaces, and Windows reserved device names
    (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`), truncating cleanly while preserving extensions.
    """
    effective_max = (
        max_length
        if isinstance(max_length, int) and not isinstance(max_length, bool) and max_length >= 1
        else _DEFAULT_MAX_FILENAME_LENGTH
    )

    raw_fb = fallback if isinstance(fallback, str) and fallback.strip() else _DEFAULT_FALLBACK_FILENAME
    safe_fallback = (
        _sanitize_filename_candidate(raw_fb, effective_max)
        or _sanitize_filename_candidate(_DEFAULT_FALLBACK_FILENAME, effective_max)
        or "u"[:effective_max]
    )

    if not isinstance(raw_filename, str) or not raw_filename:
        return safe_fallback

    cleaned = _sanitize_filename_candidate(raw_filename, effective_max)
    return cleaned or safe_fallback


def sniff_mime_magic(data: bytes | bytearray | memoryview) -> str | None:
    """
    Inspect leading magic bytes of a buffer and return canonical MIME type or `None`.

    Detects: `application/pdf`, `image/png`, `image/jpeg`, `image/gif`, `image/webp`,
    `audio/wav`, `audio/mpeg`, `audio/ogg`, `video/webm`, `application/zip`.
    """
    if not isinstance(data, (bytes, bytearray, memoryview)) or len(data) == 0:
        return None

    head = bytes(data[:64])
    length = len(head)

    if length >= 5 and head.startswith(b"%PDF-"):
        return "application/pdf"

    if length >= 8 and head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"

    if length >= 3 and head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"

    if length >= 6 and (head.startswith(b"GIF87a") or head.startswith(b"GIF89a")):
        return "image/gif"

    if length >= 12 and head[0:4] == b"RIFF":
        fourcc = head[8:12]
        if fourcc == b"WEBP":
            return "image/webp"
        if fourcc == b"WAVE":
            return "audio/wav"

    if length >= 4 and head.startswith(b"OggS"):
        return "audio/ogg"

    if length >= 4 and head.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"

    if length >= 4 and head[0:4] in {b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"}:
        return "application/zip"

    if length >= 3 and head.startswith(b"ID3"):
        return "audio/mpeg"

    # MPEG Audio Frame Sync: 11 set sync bits (0xFF, 0xE0), valid version (!= 01), valid layer (!= 00),
    # and non-0xF bitrate nibble when 3rd byte is available (prevents matching raw 0xFF padding).
    if (
        length >= 2
        and head[0] == 0xFF
        and (head[1] & 0xE0) == 0xE0
        and (head[1] & 0x18) != 0x08
        and (head[1] & 0x06) != 0x00
        and (length < 3 or (head[2] & 0xF0) != 0xF0)
    ):
        return "audio/mpeg"

    return None


def _matches_mime_pattern(
    effective_mime: str,
    detected_mime: str | None,
    pattern: str,
    require_magic_match: bool,
) -> bool:
    norm_pattern = _normalize_mime_token(pattern)
    if not norm_pattern or not effective_mime:
        return False
    if norm_pattern in {"*/*", "*"}:
        return True
    if norm_pattern.endswith("/*"):
        family = norm_pattern[:-2]
        prefix = f"{family}/"
        if require_magic_match and family in _MAGIC_VERIFIABLE_FAMILIES:
            if detected_mime is None:
                return False
            if detected_mime.startswith(prefix):
                return True
            return family == "audio" and effective_mime == "audio/webm" and detected_mime == "video/webm"
        return effective_mime.startswith(prefix)
    if effective_mime == norm_pattern:
        return True
    return bool(
        detected_mime == "video/webm"
        and (
            (effective_mime == "video/webm" and norm_pattern == "audio/webm")
            or (effective_mime == "audio/webm" and norm_pattern == "video/webm")
        )
    )


def _pattern_requires_magic(pattern: str) -> bool:
    norm = _normalize_mime_token(pattern)
    if norm in _MAGIC_VERIFIABLE_MIMES:
        return True
    return norm.endswith("/*") and norm[:-2] in _MAGIC_VERIFIABLE_FAMILIES


def _contains_svg_or_active_markup(data: bytes | bytearray | memoryview) -> bool:
    probe = bytes(data[:4096]).lstrip().lower()
    return (
        b"<svg" in probe
        or b"<script" in probe
        or probe.startswith(b"<!doctype html")
        or probe.startswith(b"<html")
    )


def verify_upload_mime(
    data: bytes | bytearray | memoryview,
    declared_mime: str = "",
    *,
    allowed_mime_types: Sequence[str] | set[str] | None = None,
    require_magic_match: bool = True,
    tool: str = "upload.mime",
) -> dict[str, Any]:
    """
    Non-throwing MIME & magic-signature validator (`INV-LEGO-01`, `INV-LEGO-18`, `INV-LEGO-20`).

    Blocks spoofed binary headers and active XML/SVG (`<svg><script>`) payloads under `image/*`
    when `require_magic_match=True`.
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "upload.mime"

    if not isinstance(data, (bytes, bytearray, memoryview)):
        return error_envelope("UPLOAD_INVALID_DATA", "Upload data must be bytes-like", None, safe_tool)

    if len(data) == 0:
        return error_envelope("UPLOAD_EMPTY", "Upload data cannot be empty (0 bytes)", {"size": 0}, safe_tool)

    raw_declared = (
        declared_mime.split(";", 1)[0].strip().lower()
        if isinstance(declared_mime, str)
        else ""
    )
    canonical_declared = _normalize_mime_token(raw_declared)
    detected = sniff_mime_magic(data)

    allow_list: list[str] | None = None
    if allowed_mime_types is not None:
        if isinstance(allowed_mime_types, str):
            allow_list = [_normalize_mime_token(allowed_mime_types)]
        elif isinstance(allowed_mime_types, (bytes, bytearray, memoryview)):
            allow_list = []
        else:
            try:
                allow_list = [
                    _normalize_mime_token(item)
                    for item in allowed_mime_types
                    if isinstance(item, str) and item.strip()
                ]
            except Exception:
                allow_list = []
        allow_list = [item for item in allow_list if item]
        if not allow_list:
            return error_envelope(
                "UPLOAD_UNSUPPORTED_MIME",
                "No MIME types are permitted by allowlist",
                {"declared_mime": raw_declared or None, "detected_mime": detected},
                safe_tool,
            )

    effective_mime = (
        "audio/webm"
        if canonical_declared == "audio/webm" and detected == "video/webm"
        else (detected or canonical_declared or "application/octet-stream")
    )

    if require_magic_match:
        allowlist_image_only = allow_list is not None and all(
            pat.startswith("image/") for pat in allow_list
        )
        if (
            raw_declared == "image/svg+xml"
            or canonical_declared == "image/svg+xml"
            or (
                (effective_mime.startswith("image/") or allowlist_image_only)
                and _contains_svg_or_active_markup(data)
            )
        ):
            return error_envelope(
                "UPLOAD_MIME_MISMATCH",
                "SVG or active script markup is blocked under magic-verified image uploads",
                {"declared_mime": raw_declared or None, "detected_mime": detected},
                safe_tool,
            )

        if (
            detected is not None
            and canonical_declared
            and canonical_declared != "application/octet-stream"
            and not _are_mimes_equivalent(canonical_declared, detected)
        ):
            return error_envelope(
                "UPLOAD_MIME_MISMATCH",
                f"Declared MIME '{raw_declared}' does not match detected magic '{detected}'",
                {"declared_mime": raw_declared, "detected_mime": detected},
                safe_tool,
            )

        if detected is None:
            declared_needs_magic = bool(canonical_declared) and (
                canonical_declared in _MAGIC_VERIFIABLE_MIMES
                or canonical_declared.startswith(("image/", "audio/", "video/"))
            )
            allowlist_strictly_binary = allow_list is not None and all(
                _pattern_requires_magic(pat) for pat in allow_list
            )
            if declared_needs_magic or (
                allowlist_strictly_binary
                and (not canonical_declared or canonical_declared == "application/octet-stream")
            ):
                return error_envelope(
                    "UPLOAD_MIME_MISMATCH",
                    "Upload lacks valid binary magic signature for declared/allowed MIME type",
                    {"declared_mime": raw_declared or None, "detected_mime": None},
                    safe_tool,
                )

    if allow_list is not None and not any(
        _matches_mime_pattern(effective_mime, detected, pat, require_magic_match)
        for pat in allow_list
    ):
        return error_envelope(
            "UPLOAD_UNSUPPORTED_MIME",
            f"Unsupported upload MIME type: {effective_mime}",
            {
                "mime_type": effective_mime,
                "declared_mime": raw_declared or None,
                "detected_mime": detected,
                "allowed_mime_types": allow_list,
            },
            safe_tool,
        )

    return ok_envelope(
        safe_tool,
        "Upload MIME verified",
        {
            "mime_type": effective_mime,
            "declared_mime": raw_declared or None,
            "detected_mime": detected,
        },
    )


async def read_bounded_upload(
    upload_or_stream: Any,
    *,
    max_bytes: int = _DEFAULT_MAX_UPLOAD_BYTES,
    chunk_size: int = _DEFAULT_CHUNK_SIZE,
    filename: str | None = None,
    content_type: str | None = None,
    allowed_mime_types: Sequence[str] | set[str] | None = None,
    require_magic_match: bool = True,
    tool: str = "upload.read",
) -> dict[str, Any]:
    """
    Read an upload stream (`UploadFile`, file-like object, async byte iterable, or `bytes`)
    enforcing `max_bytes` chunk-by-chunk BEFORE buffering overflow (`INV-LEGO-18`, `INV-LEGO-20`).
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "upload.read"

    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1:
        return error_envelope("UPLOAD_INVALID_CONFIG", "max_bytes must be an integer >= 1", None, safe_tool)

    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size < 1:
        return error_envelope("UPLOAD_INVALID_CONFIG", "chunk_size must be an integer >= 1", None, safe_tool)

    orig_name = filename if filename is not None else ""
    declared_ct = content_type if content_type is not None else ""
    buf = bytearray()

    read_fn = None
    if not isinstance(upload_or_stream, (bytes, bytearray, memoryview)):
        try:
            candidate_read = getattr(upload_or_stream, "read", None)
            if callable(candidate_read):
                read_fn = candidate_read
        except Exception as exc:
            return error_envelope(
                "UPLOAD_READ_ERROR",
                str(exc) or "Failed inspecting upload stream",
                None,
                safe_tool,
            )

    if isinstance(upload_or_stream, (bytes, bytearray, memoryview)):
        raw_len = upload_or_stream.nbytes if isinstance(upload_or_stream, memoryview) else len(upload_or_stream)
        if raw_len > max_bytes:
            return error_envelope(
                "UPLOAD_TOO_LARGE",
                f"Upload size ({raw_len} bytes) exceeds maximum ({max_bytes} bytes)",
                {"size": raw_len, "max_bytes": max_bytes},
                safe_tool,
            )
        if isinstance(upload_or_stream, memoryview) and (not upload_or_stream.c_contiguous or upload_or_stream.itemsize != 1):
            buf.extend(upload_or_stream.tobytes())
        else:
            buf.extend(upload_or_stream)
    elif read_fn is not None:
        if filename is None:
            try:
                attr_name = getattr(upload_or_stream, "filename", None) or getattr(upload_or_stream, "name", None)
            except Exception:
                attr_name = None
            if isinstance(attr_name, str):
                orig_name = attr_name
        if content_type is None:
            try:
                attr_ct = getattr(upload_or_stream, "content_type", None)
            except Exception:
                attr_ct = None
            if isinstance(attr_ct, str):
                declared_ct = attr_ct

        read_step = min(chunk_size, max_bytes + 1)
        try:
            while True:
                maybe_chunk = read_fn(read_step)
                chunk = await maybe_chunk if inspect.isawaitable(maybe_chunk) else maybe_chunk
                if not chunk:
                    break
                chunk_bytes = chunk.encode("utf-8") if isinstance(chunk, str) else chunk
                if not isinstance(chunk_bytes, (bytes, bytearray, memoryview)):
                    buf.clear()
                    return error_envelope(
                        "UPLOAD_INVALID_DATA",
                        "Stream read() returned non-bytes chunk",
                        None,
                        safe_tool,
                    )
                chunk_len = chunk_bytes.nbytes if isinstance(chunk_bytes, memoryview) else len(chunk_bytes)
                next_total = len(buf) + chunk_len
                if next_total > max_bytes:
                    buf.clear()
                    return error_envelope(
                        "UPLOAD_TOO_LARGE",
                        f"Upload stream exceeded maximum size ({max_bytes} bytes)",
                        {"read_bytes": next_total, "max_bytes": max_bytes},
                        safe_tool,
                    )
                if isinstance(chunk_bytes, memoryview) and (not chunk_bytes.c_contiguous or chunk_bytes.itemsize != 1):
                    buf.extend(chunk_bytes.tobytes())
                else:
                    buf.extend(chunk_bytes)
        except Exception as exc:
            buf.clear()
            return error_envelope(
                "UPLOAD_READ_ERROR",
                str(exc) or "Failed reading upload stream",
                None,
                safe_tool,
            )
    elif isinstance(upload_or_stream, AsyncIterable):
        try:
            async for chunk in upload_or_stream:
                if not chunk:
                    continue
                chunk_bytes = chunk.encode("utf-8") if isinstance(chunk, str) else chunk
                if not isinstance(chunk_bytes, (bytes, bytearray, memoryview)):
                    buf.clear()
                    return error_envelope(
                        "UPLOAD_INVALID_DATA",
                        "Async stream yielded non-bytes chunk",
                        None,
                        safe_tool,
                    )
                chunk_len = chunk_bytes.nbytes if isinstance(chunk_bytes, memoryview) else len(chunk_bytes)
                next_total = len(buf) + chunk_len
                if next_total > max_bytes:
                    buf.clear()
                    return error_envelope(
                        "UPLOAD_TOO_LARGE",
                        f"Upload stream exceeded maximum size ({max_bytes} bytes)",
                        {"read_bytes": next_total, "max_bytes": max_bytes},
                        safe_tool,
                    )
                if isinstance(chunk_bytes, memoryview) and (not chunk_bytes.c_contiguous or chunk_bytes.itemsize != 1):
                    buf.extend(chunk_bytes.tobytes())
                else:
                    buf.extend(chunk_bytes)
        except Exception as exc:
            buf.clear()
            return error_envelope(
                "UPLOAD_READ_ERROR",
                str(exc) or "Failed iterating async upload stream",
                None,
                safe_tool,
            )
    else:
        return error_envelope(
            "UPLOAD_INVALID_SOURCE",
            "Expected UploadFile, readable stream, async byte iterable, or bytes-like object",
            None,
            safe_tool,
        )

    if len(buf) == 0:
        return error_envelope("UPLOAD_EMPTY", "Uploaded payload cannot be empty (0 bytes)", {"size": 0}, safe_tool)

    safe_name = sanitize_upload_filename(str(orig_name or ""))
    detected = sniff_mime_magic(buf)

    if allowed_mime_types is not None or require_magic_match:
        mime_res = verify_upload_mime(
            buf,
            str(declared_ct or ""),
            allowed_mime_types=allowed_mime_types,
            require_magic_match=require_magic_match,
            tool=safe_tool,
        )
        if not mime_res["ok"]:
            buf.clear()
            return mime_res
        mime_out = mime_res["data"]["mime_type"]
    else:
        norm_ct = _normalize_mime_token(declared_ct)
        mime_out = norm_ct or detected or "application/octet-stream"

    final_bytes = bytes(buf)
    buf.clear()

    return ok_envelope(
        safe_tool,
        "Upload read and verified",
        {
            "filename": safe_name,
            "original_filename": str(orig_name or ""),
            "mime_type": mime_out,
            "detected_mime": detected,
            "size": len(final_bytes),
            "data": final_bytes,
        },
    )


# ---------------------------------------------------------------------------
# Zero-Extract ZIP Central-Directory Inspector & JPEG Capture EXIF Reader
# ---------------------------------------------------------------------------

DEFAULT_SAFE_ZIP_LIMITS: MappingProxyType[str, Any] = MappingProxyType(
    {
        "max_entries": 10_064,
        "max_entry_uncompressed_bytes": 64 * 1024 * 1024,
        "max_total_uncompressed_bytes": 8 * 1024 * 1024 * 1024,
        "max_compression_ratio": 100.0,
        "compression_ratio_min_bytes": 1024 * 1024,
        "allowed_compression_methods": (0, 8),
    }
)

CAPTURE_EXIF_HEAD_BYTES = 64 * 1024

_ZIP_EOCD_SIG = 0x06054B50
_ZIP64_LOCATOR_SIG = 0x07064B50
_ZIP64_EOCD_SIG = 0x06064B50
_ZIP_CD_SIG = 0x02014B50
_ZIP_LFH_SIG = 0x04034B50
_ZIP_EXTRA_INFOZIP_UNICODE_PATH = 0x7075
_ZIP_MAX_EOCD_SEARCH = 65_557
_ZIP_MAX_SAFE_INT = (1 << 53) - 1
_ZIP_UNIX_SYMLINK_MODE = 0o120000
_ZIP_UNIX_FILE_TYPE_MASK = 0o170000
_ZIP_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_ZIP_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

_EXIF_TAG_ORIENTATION = 0x0112
_EXIF_TAG_IFD_POINTER = 0x8769
_EXIF_TAG_DATE_TIME_ORIGINAL = 0x9003
_EXIF_TAG_OFFSET_TIME_ORIGINAL = 0x9011
_EXIF_TAG_SUB_SEC_TIME_ORIGINAL = 0x9291
_EXIF_TYPE_ASCII = 2
_EXIF_TYPE_SHORT = 3
_EXIF_TYPE_LONG = 4
_EXIF_TYPE_IFD = 13
_EXIF_MAX_IFD_ENTRIES = 512
_EXIF_DATE_TIME_RE = re.compile(r"^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})\Z")
_EXIF_SUB_SEC_RE = re.compile(r"^\d+\Z")
_EXIF_OFFSET_RE = re.compile(r"^([+-])(\d{2}):(\d{2})\Z")


def _is_ignored_archive_metadata(name: str) -> bool:
    for seg in name.split("/"):
        if not seg:
            continue
        low = seg.lower()
        if low in {"__macosx", ".ds_store", "thumbs.db"} or seg.startswith("._"):
            return True
    return False


def _check_unsafe_archive_path(raw_name: str) -> str | None:
    if not raw_name or not isinstance(raw_name, str):
        return "Archive entry has an empty name"
    if _ZIP_CONTROL_CHAR_RE.search(raw_name):
        return f'Archive entry "{raw_name}" contains control or NUL characters'
    if "\\" in raw_name:
        return f'Archive entry "{raw_name}" contains Windows backslash separators'
    if raw_name.startswith("/"):
        return f'Archive entry "{raw_name}" uses an absolute path'
    if _ZIP_WINDOWS_DRIVE_RE.match(raw_name):
        return f'Archive entry "{raw_name}" contains a drive prefix'
    stripped = raw_name[:-1] if raw_name.endswith("/") else raw_name
    if not stripped:
        return "Archive entry resolves to an empty path"
    for part in stripped.split("/"):
        if part in {"", ".", ".."}:
            return f'Archive entry "{raw_name}" contains unsafe path traversal segment'
    return None


def _inspect_extra_infozip_unicode_paths(
    buf: memoryview, extra_start: int, extra_len: int, expected_name: str
) -> dict[str, Any] | None:
    ex = extra_start
    extra_end = extra_start + extra_len
    while ex + 4 <= extra_end:
        header_id, data_size = struct.unpack_from("<HH", buf, ex)
        data_pos = ex + 4
        if data_pos + data_size > extra_end:
            return {"code": "ZIP_INVALID", "message": "Truncated extra field block"}
        if header_id == _ZIP_EXTRA_INFOZIP_UNICODE_PATH:
            if data_size < 5:
                return {"code": "ZIP_INVALID", "message": "Truncated Info-ZIP Unicode Path extra field"}
            uni_path = bytes(buf[data_pos + 5 : data_pos + data_size]).decode("utf-8", errors="replace")
            uni_err = _check_unsafe_archive_path(uni_path)
            if uni_err or uni_path != expected_name:
                return {
                    "code": "ZIP_UNSAFE_PATH",
                    "message": uni_err or f'Info-ZIP Unicode Path extra field ("{uni_path}") disagrees with entry name ("{expected_name}")',
                    "unicode_path": uni_path,
                }
        ex = data_pos + data_size
    if ex != extra_end:
        return {"code": "ZIP_INVALID", "message": "Trailing unparsed bytes in ZIP extra field"}
    return None


def _detect_single_wrapper_folder(names: list[str], known_root_dirs: set[str] | None) -> str | None:
    if not names:
        return None
    candidate: str | None = None
    for name in names:
        slash = name.find("/")
        if slash <= 0:
            return None
        top = name[:slash]
        if known_root_dirs and top in known_root_dirs:
            return None
        if candidate is None:
            candidate = top
        elif candidate != top:
            return None
    return candidate


def inspect_safe_zip_archive(
    data: bytes | bytearray | memoryview,
    *,
    max_entries: int | None = None,
    max_entry_uncompressed_bytes: int | None = None,
    max_total_uncompressed_bytes: int | None = None,
    max_compression_ratio: float | None = None,
    compression_ratio_min_bytes: int | None = None,
    allowed_compression_methods: Iterable[int] | None = None,
    ignore_metadata_files: bool = True,
    strip_wrapper_folder: bool = True,
    known_root_dirs: Iterable[str] | None = None,
    tool: str = "upload.zip",
) -> dict[str, Any]:
    """
    Inspect a ZIP archive purely from its End-of-Central-Directory and Central Directory
    headers without inflating any payload (`INV-LEGO-18`, `INV-LEGO-20`).
    """
    safe_tool = tool.strip() if isinstance(tool, str) and tool.strip() else "upload.zip"
    def _finite_nonneg_int(val: Any, default: int) -> int:
        if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val >= 0:
            return int(val)
        return default

    eff_max_entries = (
        max_entries
        if isinstance(max_entries, int) and not isinstance(max_entries, bool) and max_entries >= 0
        else int(DEFAULT_SAFE_ZIP_LIMITS["max_entries"])
    )
    eff_max_entry_bytes = _finite_nonneg_int(
        max_entry_uncompressed_bytes, int(DEFAULT_SAFE_ZIP_LIMITS["max_entry_uncompressed_bytes"])
    )
    eff_max_total_bytes = _finite_nonneg_int(
        max_total_uncompressed_bytes, int(DEFAULT_SAFE_ZIP_LIMITS["max_total_uncompressed_bytes"])
    )
    eff_max_ratio = (
        float(max_compression_ratio)
        if isinstance(max_compression_ratio, (int, float))
        and not isinstance(max_compression_ratio, bool)
        and math.isfinite(max_compression_ratio)
        and max_compression_ratio > 0
        else float(DEFAULT_SAFE_ZIP_LIMITS["max_compression_ratio"])
    )
    eff_ratio_min_bytes = _finite_nonneg_int(
        compression_ratio_min_bytes, int(DEFAULT_SAFE_ZIP_LIMITS["compression_ratio_min_bytes"])
    )
    allowed_methods = (
        {m for m in allowed_compression_methods if isinstance(m, int) and not isinstance(m, bool) and m >= 0}
        if allowed_compression_methods is not None
        else set(DEFAULT_SAFE_ZIP_LIMITS["allowed_compression_methods"])
    )
    ignore_meta = ignore_metadata_files is not False
    strip_wrapper = strip_wrapper_folder is not False
    root_dir_set = {str(d) for d in known_root_dirs} if known_root_dirs is not None else None

    if not isinstance(data, (bytes, bytearray, memoryview)) or len(data) < 22:
        return error_envelope(
            "ZIP_INVALID",
            "Buffer is too small to contain a valid ZIP End-of-Central-Directory record",
            {"issues": [{"code": "ZIP_INVALID", "message": "Buffer is smaller than 22 bytes"}]},
            safe_tool,
        )

    buf = memoryview(data)
    length = len(buf)
    min_search = max(0, length - _ZIP_MAX_EOCD_SEARCH)
    eocd_offset = -1
    for pos in range(length - 22, min_search - 1, -1):
        if struct.unpack_from("<I", buf, pos)[0] == _ZIP_EOCD_SIG:
            comment_len = struct.unpack_from("<H", buf, pos + 20)[0]
            if pos + 22 + comment_len == length:
                eocd_offset = pos
                break

    if eocd_offset < 0:
        return error_envelope(
            "ZIP_INVALID",
            "Could not locate ZIP End-of-Central-Directory signature",
            {"issues": [{"code": "ZIP_INVALID", "message": "Missing ZIP EOCD signature"}]},
            safe_tool,
        )

    total_entries = struct.unpack_from("<H", buf, eocd_offset + 10)[0]
    cd_size = struct.unpack_from("<I", buf, eocd_offset + 12)[0]
    cd_offset = struct.unpack_from("<I", buf, eocd_offset + 16)[0]
    is_zip64 = False
    cd_ceiling = eocd_offset

    if total_entries == 0xFFFF or cd_size == 0xFFFFFFFF or cd_offset == 0xFFFFFFFF:
        locator_offset = eocd_offset - 20
        if locator_offset < 0 or struct.unpack_from("<I", buf, locator_offset)[0] != _ZIP64_LOCATOR_SIG:
            return error_envelope(
                "ZIP_INVALID",
                "Zip64 archive is missing Zip64 EOCD locator",
                {"issues": [{"code": "ZIP_INVALID", "message": "Missing Zip64 EOCD locator"}]},
                safe_tool,
            )
        z64_eocd_offset = struct.unpack_from("<Q", buf, locator_offset + 8)[0]
        if z64_eocd_offset + 56 > locator_offset or struct.unpack_from("<I", buf, z64_eocd_offset)[0] != _ZIP64_EOCD_SIG:
            return error_envelope(
                "ZIP_INVALID",
                "Zip64 EOCD record is truncated or has invalid signature",
                {"issues": [{"code": "ZIP_INVALID", "message": "Invalid Zip64 EOCD record"}]},
                safe_tool,
            )
        z64_entries = struct.unpack_from("<Q", buf, z64_eocd_offset + 32)[0]
        z64_size = struct.unpack_from("<Q", buf, z64_eocd_offset + 40)[0]
        z64_offset = struct.unpack_from("<Q", buf, z64_eocd_offset + 48)[0]
        if z64_entries > _ZIP_MAX_SAFE_INT or z64_size > _ZIP_MAX_SAFE_INT or z64_offset > _ZIP_MAX_SAFE_INT:
            return error_envelope(
                "ZIP_INVALID",
                "Zip64 header fields exceed safe integer bounds",
                {"issues": [{"code": "ZIP_INVALID", "message": "Zip64 field overflow"}]},
                safe_tool,
            )
        total_entries = z64_entries
        cd_size = z64_size
        cd_offset = z64_offset
        is_zip64 = True
        cd_ceiling = min(z64_eocd_offset, locator_offset)

    if cd_offset + cd_size > cd_ceiling:
        return error_envelope(
            "ZIP_INVALID",
            "ZIP Central Directory extends past End-of-Central-Directory record",
            {"issues": [{"code": "ZIP_INVALID", "message": "Central Directory bounds out of range"}]},
            safe_tool,
        )

    issues: list[dict[str, Any]] = []
    if total_entries > eff_max_entries:
        issues.append(
            {
                "code": "ZIP_TOO_MANY_ENTRIES",
                "message": f"Archive declares {total_entries} entries, exceeding ceiling of {eff_max_entries}",
                "details": {"total_entries": total_entries, "max_entries": eff_max_entries},
            }
        )
        return error_envelope(
            "ZIP_VALIDATION_FAILED",
            f"ZIP archive failed safety inspection ({len(issues)} issue(s))",
            {
                "issues": issues,
                "entries": [],
                "skipped": [],
                "wrapper_folder": None,
                "is_zip64": is_zip64,
                "total_entries": total_entries,
                "total_compressed_bytes": 0,
                "total_uncompressed_bytes": 0,
            },
            safe_tool,
        )

    raw_entries: list[dict[str, Any]] = []
    cursor = cd_offset
    cd_end = cd_offset + cd_size
    total_compressed = 0
    total_uncompressed = 0

    for idx in range(total_entries):
        if cursor + 46 > cd_end or struct.unpack_from("<I", buf, cursor)[0] != _ZIP_CD_SIG:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f"Corrupt or truncated Central Directory header at entry index {idx}",
                    "details": {"entry_index": idx},
                }
            )
            break

        gp_flag = struct.unpack_from("<H", buf, cursor + 8)[0]
        comp_method = struct.unpack_from("<H", buf, cursor + 10)[0]
        comp_size = struct.unpack_from("<I", buf, cursor + 20)[0]
        uncomp_size = struct.unpack_from("<I", buf, cursor + 24)[0]
        fname_len = struct.unpack_from("<H", buf, cursor + 28)[0]
        extra_len = struct.unpack_from("<H", buf, cursor + 30)[0]
        comment_len = struct.unpack_from("<H", buf, cursor + 32)[0]
        external_attr = struct.unpack_from("<I", buf, cursor + 38)[0]
        local_offset = struct.unpack_from("<I", buf, cursor + 42)[0]

        name_start = cursor + 46
        extra_start = name_start + fname_len
        next_cursor = extra_start + extra_len + comment_len
        if next_cursor > cd_end:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f"Central Directory entry {idx} length exceeds directory bounds",
                    "details": {"entry_index": idx},
                }
            )
            break

        cd_name_bytes = bytes(buf[name_start:extra_start])
        cd_is_utf8 = (gp_flag & 0x0800) != 0
        if cd_is_utf8:
            name = cd_name_bytes.decode("utf-8", errors="replace")
        else:
            try:
                name = cd_name_bytes.decode("utf-8")
            except UnicodeDecodeError:
                name = cd_name_bytes.decode("cp437")
        cd_name_crc32 = zlib.crc32(cd_name_bytes) & 0xFFFFFFFF

        need_z64 = uncomp_size == 0xFFFFFFFF or comp_size == 0xFFFFFFFF or local_offset == 0xFFFFFFFF
        z64_seen = False
        z64_resolved = not need_z64
        unicode_issue: dict[str, Any] | None = None
        extra_corrupt = False
        ex = extra_start
        extra_end = extra_start + extra_len
        while ex + 4 <= extra_end:
            header_id, data_size = struct.unpack_from("<HH", buf, ex)
            data_pos = ex + 4
            if data_pos + data_size > extra_end:
                extra_corrupt = True
                break
            if header_id == 0x0001 and need_z64:
                if z64_seen:
                    extra_corrupt = True
                    break
                z64_seen = True
                fpos = data_pos
                ok_z64 = True
                if uncomp_size == 0xFFFFFFFF:
                    if fpos + 8 <= data_pos + data_size:
                        v = struct.unpack_from("<Q", buf, fpos)[0]
                        if v > _ZIP_MAX_SAFE_INT:
                            ok_z64 = False
                        else:
                            uncomp_size = v
                            fpos += 8
                    else:
                        ok_z64 = False
                if ok_z64 and comp_size == 0xFFFFFFFF:
                    if fpos + 8 <= data_pos + data_size:
                        v = struct.unpack_from("<Q", buf, fpos)[0]
                        if v > _ZIP_MAX_SAFE_INT:
                            ok_z64 = False
                        else:
                            comp_size = v
                            fpos += 8
                    else:
                        ok_z64 = False
                if ok_z64 and local_offset == 0xFFFFFFFF:
                    if fpos + 8 <= data_pos + data_size:
                        v = struct.unpack_from("<Q", buf, fpos)[0]
                        if v > _ZIP_MAX_SAFE_INT:
                            ok_z64 = False
                        else:
                            local_offset = v
                    else:
                        ok_z64 = False
                z64_resolved = ok_z64
            elif header_id == _ZIP_EXTRA_INFOZIP_UNICODE_PATH:
                if data_size < 5:
                    extra_corrupt = True
                    break
                up_version, up_crc = struct.unpack_from("<BI", buf, data_pos)
                uni_path = bytes(buf[data_pos + 5 : data_pos + data_size]).decode("utf-8", errors="replace")
                uni_err = _check_unsafe_archive_path(uni_path)
                if uni_err:
                    if unicode_issue is None:
                        unicode_issue = {
                            "code": "ZIP_UNSAFE_PATH",
                            "message": uni_err,
                            "details": {"entry": name, "unicode_path": uni_path},
                        }
                elif not cd_is_utf8 and up_version == 1 and up_crc == cd_name_crc32:
                    name = uni_path
                elif unicode_issue is None and uni_path != name:
                    unicode_issue = {
                        "code": "ZIP_UNSAFE_PATH",
                        "message": f'Info-ZIP Unicode Path extra field ("{uni_path}") disagrees with Central Directory name ("{name}")',
                        "details": {"entry": name, "unicode_path": uni_path},
                    }
            ex = data_pos + data_size
        if ex != extra_end:
            extra_corrupt = True

        if extra_corrupt or not z64_resolved:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f"Invalid or unresolved Zip64/extra field at entry index {idx}",
                    "details": {"entry_index": idx, "entry": name},
                }
            )
            break

        if unicode_issue is not None:
            issues.append(unicode_issue)
            cursor = next_cursor
            continue

        if local_offset < 0 or local_offset + 30 > cd_offset:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f'Local File Header offset ({local_offset}) out of bounds for "{name}"',
                    "details": {"entry_index": idx, "entry": name, "local_header_offset": local_offset, "cd_offset": cd_offset},
                }
            )
            cursor = next_cursor
            continue

        lfh_encrypted = False
        if struct.unpack_from("<I", buf, local_offset)[0] != _ZIP_LFH_SIG:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f'Missing Local File Header signature at offset {local_offset} for "{name}"',
                    "details": {"entry_index": idx, "entry": name, "local_header_offset": local_offset},
                }
            )
            cursor = next_cursor
            continue
        lfh_gp_flag = struct.unpack_from("<H", buf, local_offset + 6)[0]
        lfh_method = struct.unpack_from("<H", buf, local_offset + 8)[0]
        lfh_comp_size = struct.unpack_from("<I", buf, local_offset + 18)[0]
        lfh_uncomp_size = struct.unpack_from("<I", buf, local_offset + 22)[0]
        lfh_name_len = struct.unpack_from("<H", buf, local_offset + 26)[0]
        lfh_extra_len = struct.unpack_from("<H", buf, local_offset + 28)[0]
        if local_offset + 30 + lfh_name_len + lfh_extra_len > cd_offset:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f'Local File Header extends past Central Directory for "{name}"',
                    "details": {"entry_index": idx, "entry": name, "local_header_offset": local_offset},
                }
            )
            cursor = next_cursor
            continue
        lfh_encrypted = (lfh_gp_flag & 0x01) != 0 or (lfh_gp_flag & 0x40) != 0
        lfh_name_bytes = bytes(buf[local_offset + 30 : local_offset + 30 + lfh_name_len])
        if lfh_name_bytes != cd_name_bytes:
            lfh_name = lfh_name_bytes.decode("utf-8", errors="replace")
            issues.append(
                {
                    "code": "ZIP_UNSAFE_PATH",
                    "message": f'Local File Header name ("{lfh_name}") disagrees with Central Directory name ("{name}")',
                    "details": {"entry": name, "lfh_name": lfh_name},
                }
            )
            cursor = next_cursor
            continue
        if lfh_method != comp_method:
            issues.append(
                {
                    "code": "ZIP_INVALID",
                    "message": f'Local File Header compression method ({lfh_method}) disagrees with Central Directory ({comp_method}) for "{name}"',
                    "details": {"entry": name, "lfh_method": lfh_method, "compression_method": comp_method},
                }
            )
            cursor = next_cursor
            continue
        lfh_extra_start = local_offset + 30 + lfh_name_len
        lfh_need_z64 = lfh_comp_size == 0xFFFFFFFF or lfh_uncomp_size == 0xFFFFFFFF
        if (lfh_gp_flag & 0x08) == 0 and lfh_need_z64:
            lfh_z64_seen = False
            lfh_z64_resolved = False
            lfh_z64_corrupt = False
            lex = lfh_extra_start
            lex_end = lfh_extra_start + lfh_extra_len
            while lex + 4 <= lex_end:
                l_hdr_id, l_data_size = struct.unpack_from("<HH", buf, lex)
                l_data_pos = lex + 4
                if l_data_pos + l_data_size > lex_end:
                    lfh_z64_corrupt = True
                    break
                if l_hdr_id == 0x0001:
                    if lfh_z64_seen:
                        lfh_z64_corrupt = True
                        break
                    lfh_z64_seen = True
                    lfpos = l_data_pos
                    ok_lz64 = True
                    if lfh_uncomp_size == 0xFFFFFFFF or (lfh_comp_size == 0xFFFFFFFF and l_data_size >= 16):
                        if lfpos + 8 <= l_data_pos + l_data_size:
                            lv = struct.unpack_from("<Q", buf, lfpos)[0]
                            if lv > _ZIP_MAX_SAFE_INT:
                                ok_lz64 = False
                            else:
                                lfh_uncomp_size = lv
                                lfpos += 8
                        else:
                            ok_lz64 = False
                    if ok_lz64 and lfh_comp_size == 0xFFFFFFFF:
                        if lfpos + 8 <= l_data_pos + l_data_size:
                            lv = struct.unpack_from("<Q", buf, lfpos)[0]
                            if lv > _ZIP_MAX_SAFE_INT:
                                ok_lz64 = False
                            else:
                                lfh_comp_size = lv
                                lfpos += 8
                        else:
                            ok_lz64 = False
                    lfh_z64_resolved = ok_lz64
                lex = l_data_pos + l_data_size
            if lex != lex_end:
                lfh_z64_corrupt = True
            if lfh_z64_corrupt or not lfh_z64_resolved:
                issues.append(
                    {
                        "code": "ZIP_INVALID",
                        "message": f'Invalid or unresolved local Zip64 extra field for "{name}"',
                        "details": {"entry_index": idx, "entry": name},
                    }
                )
                cursor = next_cursor
                continue
        if (lfh_gp_flag & 0x08) == 0:
            if lfh_comp_size != comp_size or lfh_uncomp_size != uncomp_size:
                issues.append(
                    {
                        "code": "ZIP_INVALID",
                        "message": f'Local File Header sizes disagree with Central Directory for "{name}"',
                        "details": {"entry": name, "lfh_comp_size": lfh_comp_size, "lfh_uncomp_size": lfh_uncomp_size},
                    }
                )
                cursor = next_cursor
                continue
        lfh_extra_err = _inspect_extra_infozip_unicode_paths(
            buf, lfh_extra_start, lfh_extra_len, name
        )
        if lfh_extra_err is not None:
            issues.append(
                {
                    "code": lfh_extra_err["code"],
                    "message": lfh_extra_err["message"],
                    "details": {
                        "entry": name,
                        **({"unicode_path": lfh_extra_err["unicode_path"]} if "unicode_path" in lfh_extra_err else {}),
                    },
                }
            )
            cursor = next_cursor
            continue

        unix_mode = external_attr >> 16
        is_symlink = (unix_mode & _ZIP_UNIX_FILE_TYPE_MASK) == _ZIP_UNIX_SYMLINK_MODE
        is_directory = name.endswith("/")
        is_encrypted = (gp_flag & 0x01) != 0 or (gp_flag & 0x40) != 0 or lfh_encrypted

        raw_entries.append(
            {
                "name": name,
                "compressed_size": comp_size,
                "uncompressed_size": uncomp_size,
                "compression_method": comp_method,
                "local_header_offset": local_offset,
                "is_directory": is_directory,
                "is_symlink": is_symlink,
                "is_encrypted": is_encrypted,
            }
        )
        total_compressed += comp_size
        total_uncompressed += uncomp_size
        cursor = next_cursor

    if total_uncompressed > eff_max_total_bytes:
        issues.append(
            {
                "code": "ZIP_TOO_LARGE",
                "message": f"Archive uncompressed total ({total_uncompressed} bytes) exceeds limit ({eff_max_total_bytes} bytes)",
                "details": {
                    "total_uncompressed_bytes": total_uncompressed,
                    "max_total_uncompressed_bytes": eff_max_total_bytes,
                },
            }
        )

    if total_uncompressed >= eff_ratio_min_bytes and length > 0:
        archive_ratio = total_uncompressed / length
        if archive_ratio > eff_max_ratio:
            issues.append(
                {
                    "code": "ZIP_COMPRESSION_RATIO",
                    "message": f"Archive overall compression ratio ({archive_ratio:.1f}x > {eff_max_ratio:g}x) exceeds safety ceiling",
                    "details": {
                        "archive_bytes": length,
                        "total_uncompressed_bytes": total_uncompressed,
                        "ratio": round(archive_ratio, 2),
                        "max_compression_ratio": eff_max_ratio,
                    },
                }
            )

    valid_files: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for entry in raw_entries:
        name = entry["name"]
        if entry["is_directory"]:
            dir_err = _check_unsafe_archive_path(name)
            if dir_err:
                issues.append({"code": "ZIP_UNSAFE_PATH", "message": dir_err, "details": {"entry": name}})
            continue

        if entry["is_encrypted"]:
            issues.append({"code": "ZIP_ENCRYPTED", "message": f'Archive entry "{name}" is encrypted', "details": {"entry": name}})
            continue

        if entry["is_symlink"]:
            issues.append({"code": "ZIP_SYMLINK", "message": f'Archive entry "{name}" is a symbolic link', "details": {"entry": name}})
            continue

        path_err = _check_unsafe_archive_path(name)
        if path_err:
            issues.append({"code": "ZIP_UNSAFE_PATH", "message": path_err, "details": {"entry": name}})
            continue

        if entry["compression_method"] not in allowed_methods:
            issues.append(
                {
                    "code": "ZIP_UNSUPPORTED_COMPRESSION",
                    "message": f'Archive entry "{name}" uses unsupported compression method {entry["compression_method"]}',
                    "details": {"entry": name, "compression_method": entry["compression_method"]},
                }
            )
            continue

        if entry["uncompressed_size"] > eff_max_entry_bytes:
            issues.append(
                {
                    "code": "ZIP_ENTRY_TOO_LARGE",
                    "message": f'Archive entry "{name}" ({entry["uncompressed_size"]} bytes) exceeds max entry size ({eff_max_entry_bytes} bytes)',
                    "details": {
                        "entry": name,
                        "uncompressed_size": entry["uncompressed_size"],
                        "max_entry_uncompressed_bytes": eff_max_entry_bytes,
                    },
                }
            )
            continue

        if entry["uncompressed_size"] >= eff_ratio_min_bytes:
            ratio = float("inf") if entry["compressed_size"] == 0 else entry["uncompressed_size"] / entry["compressed_size"]
            if ratio > eff_max_ratio:
                ratio_str = "Infinity" if ratio == float("inf") else f"{ratio:.1f}"
                issues.append(
                    {
                        "code": "ZIP_COMPRESSION_RATIO",
                        "message": f'Archive entry "{name}" exceeds max compression ratio ({ratio_str}x > {eff_max_ratio:g}x)',
                        "details": {
                            "entry": name,
                            "compressed_size": entry["compressed_size"],
                            "uncompressed_size": entry["uncompressed_size"],
                            "ratio": round(ratio, 2) if ratio != float("inf") else None,
                            "max_compression_ratio": eff_max_ratio,
                        },
                    }
                )
                continue

        if ignore_meta and _is_ignored_archive_metadata(name):
            skipped.append({"name": name, "reason": "ignored_metadata"})
            continue

        valid_files.append(entry)

    wrapper_folder = (
        _detect_single_wrapper_folder([e["name"] for e in valid_files], root_dir_set)
        if strip_wrapper
        else None
    )
    prefix = f"{wrapper_folder}/" if wrapper_folder else ""
    seen_folded: set[str] = set()
    entries: list[dict[str, Any]] = []

    for entry in valid_files:
        norm_path = entry["name"][len(prefix) :] if prefix and entry["name"].startswith(prefix) else entry["name"]
        folded = unicodedata.normalize("NFC", norm_path).lower()
        if folded in seen_folded:
            issues.append(
                {
                    "code": "ZIP_DUPLICATE_ENTRY",
                    "message": f'Duplicate archive entry path "{norm_path}" (case-insensitive collision)',
                    "details": {"entry": entry["name"], "normalized_path": norm_path},
                }
            )
            continue
        seen_folded.add(folded)
        entries.append({**entry, "normalized_path": norm_path})

    payload = {
        "issues": issues,
        "entries": entries,
        "skipped": skipped,
        "wrapper_folder": wrapper_folder,
        "is_zip64": is_zip64,
        "total_entries": total_entries,
        "total_compressed_bytes": total_compressed,
        "total_uncompressed_bytes": total_uncompressed,
    }
    if issues:
        return error_envelope(
            "ZIP_VALIDATION_FAILED",
            f"ZIP archive failed safety inspection ({len(issues)} issue(s))",
            payload,
            safe_tool,
        )
    return ok_envelope(
        safe_tool,
        f"Verified safe ZIP archive with {len(entries)} file(s)",
        payload,
    )


def _parse_exif_ifd_entries(
    buf: memoryview, tiff_start: int, tiff_end: int, ifd_offset: int, endian: str
) -> list[tuple[int, int, int, int]]:
    abs_ifd = tiff_start + ifd_offset
    if abs_ifd < tiff_start or abs_ifd + 2 > tiff_end:
        return []
    count = min(struct.unpack_from(f"{endian}H", buf, abs_ifd)[0], _EXIF_MAX_IFD_ENTRIES)
    entries: list[tuple[int, int, int, int]] = []
    for i in range(count):
        pos = abs_ifd + 2 + i * 12
        if pos + 12 > tiff_end:
            break
        tag, ftype, val_count = struct.unpack_from(f"{endian}HHI", buf, pos)
        entries.append((tag, ftype, val_count, pos + 8))
    return entries


def _read_exif_ifd_ascii(
    buf: memoryview, tiff_start: int, tiff_end: int, ftype: int, val_count: int, val_field_offset: int, endian: str
) -> str | None:
    if ftype != _EXIF_TYPE_ASCII or val_count <= 0 or val_count > 256:
        return None
    if val_count <= 4:
        start = val_field_offset
    else:
        rel_off = struct.unpack_from(f"{endian}I", buf, val_field_offset)[0]
        start = tiff_start + rel_off
    if start < tiff_start or start + val_count > tiff_end:
        return None
    raw = bytes(buf[start : start + val_count]).rstrip(b"\x00")
    return raw.decode("utf-8", errors="replace").strip()


def _compute_capture_exif_timestamp(
    dt_orig: str | None, sub_sec: str | None, off_orig: str | None
) -> float | None:
    dt_m = _EXIF_DATE_TIME_RE.match(dt_orig or "")
    sub = (sub_sec or "").strip()
    off_m = _EXIF_OFFSET_RE.match(off_orig or "")
    if not dt_m or not _EXIF_SUB_SEC_RE.match(sub) or not off_m:
        return None
    year, month, day, hour, minute, second = (int(dt_m.group(i)) for i in range(1, 7))
    if not (100 <= year <= 9999 and 1 <= month <= 12 and 1 <= day <= 31 and hour <= 23 and minute <= 59 and second <= 59):
        return None
    if day > calendar.monthrange(year, month)[1]:
        return None
    offset_hours = int(off_m.group(2))
    offset_mins = int(off_m.group(3))
    if offset_hours > 14 or offset_mins > 59:
        return None
    offset_sign = -1 if off_m.group(1) == "-" else 1
    total_offset_secs = offset_sign * (offset_hours * 60 + offset_mins) * 60
    epoch_secs = calendar.timegm((year, month, day, hour, minute, second, 0, 0, 0))
    return float(epoch_secs - total_offset_secs) + float(f"0.{sub}")


def read_jpeg_capture_exif(
    data: bytes | bytearray | memoryview,
    *,
    max_head_bytes: int | None = CAPTURE_EXIF_HEAD_BYTES,
) -> dict[str, Any]:
    """
    Pure stdlib binary JPEG APP1/TIFF EXIF reader for capture-time tags (`DateTimeOriginal`,
    `SubSecTimeOriginal`, `OffsetTimeOriginal`) and `Orientation` within the first `64 KiB`.
    """
    empty: dict[str, Any] = {
        "has_exif": False,
        "orientation": None,
        "date_time_original": None,
        "sub_sec_time_original": None,
        "offset_time_original": None,
        "capture_timestamp_seconds": None,
    }
    if not isinstance(data, (bytes, bytearray, memoryview)) or len(data) < 4:
        return empty
    eff_head = (
        max_head_bytes
        if isinstance(max_head_bytes, int) and not isinstance(max_head_bytes, bool) and max_head_bytes > 0
        else CAPTURE_EXIF_HEAD_BYTES
    )
    head_len = min(len(data), eff_head)
    buf = memoryview(data)[:head_len]
    if buf[0] != 0xFF or buf[1] != 0xD8:
        return empty

    pos = 2
    while pos + 4 <= head_len:
        if buf[pos] != 0xFF:
            break
        while pos < head_len and buf[pos] == 0xFF:
            pos += 1
        if pos >= head_len:
            break
        marker = buf[pos]
        pos += 1
        if marker in (0x00, 0xDA, 0xD9):
            break
        if marker == 0x01 or (0xD0 <= marker <= 0xD7):
            continue
        if pos + 2 > head_len:
            break
        seg_len = struct.unpack_from(">H", buf, pos)[0]
        if seg_len < 2 or pos + seg_len > head_len:
            break

        if marker == 0xE1 and seg_len >= 16:
            payload_start = pos + 2
            payload_end = pos + seg_len
            if bytes(buf[payload_start : payload_start + 6]) == b"Exif\x00\x00":
                tiff_start = payload_start + 6
                bo = bytes(buf[tiff_start : tiff_start + 2])
                if bo == b"II":
                    endian = "<"
                elif bo == b"MM":
                    endian = ">"
                else:
                    pos += seg_len
                    continue
                if struct.unpack_from(f"{endian}H", buf, tiff_start + 2)[0] != 42:
                    pos += seg_len
                    continue
                ifd0_off = struct.unpack_from(f"{endian}I", buf, tiff_start + 4)[0]
                ifd0 = _parse_exif_ifd_entries(buf, tiff_start, payload_end, ifd0_off, endian)

                orientation: int | None = None
                exif_ifd_off: int | None = None
                for tag, ftype, vcount, voff in ifd0:
                    if tag == _EXIF_TAG_ORIENTATION and ftype == _EXIF_TYPE_SHORT and vcount == 1:
                        orientation = struct.unpack_from(f"{endian}H", buf, voff)[0]
                    elif tag == _EXIF_TAG_IFD_POINTER and ftype in (_EXIF_TYPE_LONG, _EXIF_TYPE_IFD) and vcount == 1:
                        exif_ifd_off = struct.unpack_from(f"{endian}I", buf, voff)[0]

                dt_orig: str | None = None
                sub_sec: str | None = None
                off_orig: str | None = None
                if exif_ifd_off is not None:
                    exif_ifd = _parse_exif_ifd_entries(buf, tiff_start, payload_end, exif_ifd_off, endian)
                    for tag, ftype, vcount, voff in exif_ifd:
                        if tag == _EXIF_TAG_DATE_TIME_ORIGINAL:
                            dt_orig = _read_exif_ifd_ascii(buf, tiff_start, payload_end, ftype, vcount, voff, endian)
                        elif tag == _EXIF_TAG_SUB_SEC_TIME_ORIGINAL:
                            sub_sec = _read_exif_ifd_ascii(buf, tiff_start, payload_end, ftype, vcount, voff, endian)
                        elif tag == _EXIF_TAG_OFFSET_TIME_ORIGINAL:
                            off_orig = _read_exif_ifd_ascii(buf, tiff_start, payload_end, ftype, vcount, voff, endian)

                return {
                    "has_exif": True,
                    "orientation": orientation,
                    "date_time_original": dt_orig,
                    "sub_sec_time_original": sub_sec,
                    "offset_time_original": off_orig,
                    "capture_timestamp_seconds": _compute_capture_exif_timestamp(dt_orig, sub_sec, off_orig),
                }

        pos += seg_len

    return empty
