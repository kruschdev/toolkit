"""1:1 Python parity tests & Carbon audit regressions for ZIP/EXIF, rate limiter, and spatial capture bricks."""

from __future__ import annotations

import calendar
import math
import struct
from typing import Any

import pytest

from krusch_toolkit import (
    DEFAULT_SAFE_ZIP_LIMITS,
    SPATIAL_CAPTURE_DEFAULTS,
    arkit_world_from_camera_to_opencv,
    create_continuous_scan_sampler,
    create_rate_limiter,
    create_tiered_rate_limiter,
    create_tracking_settle_gate,
    estimate_motion_blur_pixels,
    evaluate_input_suitability_gate,
    inspect_safe_zip_archive,
    opencv_camera_from_world_to_y_up_viewer,
    opencv_point_to_y_up_world,
    project_world_point_to_pixel,
    read_jpeg_capture_exif,
    validate_camera_trajectory,
)


def _build_synthetic_zip(entries: list[dict[str, Any]], *, zip64: bool = False) -> bytes:
    local_parts: list[bytes] = []
    cd_parts: list[bytes] = []
    local_offset = 0
    for e in entries:
        name_bytes = e["name"].encode("utf-8")
        lfh_name_bytes = e.get("lfh_name", e["name"]).encode("utf-8")
        comp_size = int(e.get("compressed_size", 16))
        uncomp_size = int(e.get("uncompressed_size", 16))
        method = int(e.get("compression_method", 0))
        lfh_method = int(e.get("lfh_method", method))
        gp_flag = int(e.get("gp_flag", 0))
        lfh_gp_flag = int(e.get("lfh_gp_flag", gp_flag))
        version_made_by = int(e.get("version_made_by", (3 << 8) | 20))
        ext_attr = int(e.get("external_attr", 0o100644 << 16))
        z64_entry = bool(e.get("zip64_entry", False))
        unresolved_z64 = bool(e.get("unresolved_zip64", False))

        this_offset = local_offset
        lfh_extra_chunks: list[bytes] = []
        if "lfh_infozip_unicode_path" in e:
            ub = e["lfh_infozip_unicode_path"].encode("utf-8")
            lfh_extra_chunks.append(struct.pack("<HHBI", 0x7075, 5 + len(ub), 1, 0) + ub)
        if e.get("lfh_trailing_extra_bytes"):
            lfh_extra_chunks.append(b"\xaa\xbb")
        lfh_extra = b"".join(lfh_extra_chunks)
        lfh_comp_size = int(e.get("lfh_compressed_size", comp_size))
        lfh_uncomp_size = int(e.get("lfh_uncompressed_size", uncomp_size))
        payload_len = int(e.get("actual_payload_bytes", min(comp_size, 16)))
        lfh = (
            struct.pack(
                "<IHHHHHIIIHH",
                int(e.get("lfh_signature", 0x04034B50)),
                20,
                lfh_gp_flag,
                lfh_method,
                0,
                0,
                0,
                lfh_comp_size & 0xFFFFFFFF,
                lfh_uncomp_size & 0xFFFFFFFF,
                len(lfh_name_bytes),
                len(lfh_extra),
            )
            + lfh_name_bytes
            + lfh_extra
            + (b"\x00" * payload_len)
        )
        local_parts.append(lfh)
        local_offset += len(lfh)

        extra_chunks: list[bytes] = []
        if z64_entry:
            z64_blk = struct.pack("<HHQQQ", 0x0001, 24, uncomp_size, comp_size, this_offset)
            extra_chunks.append(z64_blk)
            if e.get("duplicate_zip64"):
                extra_chunks.append(z64_blk)
        uni_paths = e.get("infozip_unicode_paths")
        if uni_paths is None and "infozip_unicode_path" in e:
            uni_paths = [e["infozip_unicode_path"]]
        for up in uni_paths or []:
            ub = up.encode("utf-8")
            extra_chunks.append(struct.pack("<HHBI", 0x7075, 5 + len(ub), 1, 0) + ub)
        if e.get("trailing_extra_bytes"):
            extra_chunks.append(b"\xde\xad")
        extra = b"".join(extra_chunks)

        cd = (
            struct.pack(
                "<IHHHHHHIIIHHHHHII",
                0x02014B50,
                version_made_by,
                20,
                gp_flag,
                method,
                0,
                0,
                0,
                0xFFFFFFFF if (z64_entry or unresolved_z64) else (comp_size & 0xFFFFFFFF),
                0xFFFFFFFF if (z64_entry or unresolved_z64) else (uncomp_size & 0xFFFFFFFF),
                len(name_bytes),
                len(extra),
                0,
                0,
                0,
                ext_attr,
                0xFFFFFFFF if z64_entry else (this_offset & 0xFFFFFFFF),
            )
            + name_bytes
            + extra
        )
        cd_parts.append(cd)

    local_buf = b"".join(local_parts)
    cd_buf = b"".join(cd_parts)
    cd_offset = len(local_buf)

    if zip64:
        z64_eocd = struct.pack(
            "<IQHHIIQQQQ",
            0x06064B50,
            44,
            45,
            45,
            0,
            0,
            len(entries),
            len(entries),
            len(cd_buf),
            cd_offset,
        )
        z64_loc = struct.pack("<IIQI", 0x07064B50, 0, cd_offset + len(cd_buf), 1)
        eocd = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, 0xFFFF, 0xFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0)
        return local_buf + cd_buf + z64_eocd + z64_loc + eocd

    eocd = struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(entries), len(entries), len(cd_buf), cd_offset, 0)
    return local_buf + cd_buf + eocd


def _build_synthetic_exif_jpeg(
    *,
    little_endian: bool = True,
    orientation: int = 1,
    orientation_count: int = 1,
    exif_ptr_type: int = 4,
    dt_orig: str = "2026:12:02 10:15:30",
    sub_sec: str = "250",
    off_orig: str = "-08:00",
    prepend_malformed_app1: bool = False,
) -> bytes:
    endian = "<" if little_endian else ">"
    tiff = bytearray(256)
    tiff[0:2] = b"II" if little_endian else b"MM"
    struct.pack_into(f"{endian}HI", tiff, 2, 42, 8)
    struct.pack_into(f"{endian}H", tiff, 8, 2)
    struct.pack_into(f"{endian}HHIH", tiff, 10, 0x0112, 3, orientation_count, orientation)
    struct.pack_into(f"{endian}HHII", tiff, 22, 0x8769, exif_ptr_type, 1, 40)
    struct.pack_into(f"{endian}H", tiff, 40, 3)

    cursor = 96

    def write_ascii(entry_off: int, tag: int, val: str) -> None:
        nonlocal cursor
        raw = (val + "\x00").encode("ascii")
        struct.pack_into(f"{endian}HHI", tiff, entry_off, tag, 2, len(raw))
        if len(raw) <= 4:
            tiff[entry_off + 8 : entry_off + 8 + len(raw)] = raw
        else:
            struct.pack_into(f"{endian}I", tiff, entry_off + 8, cursor)
            tiff[cursor : cursor + len(raw)] = raw
            cursor += len(raw)

    write_ascii(42, 0x9003, dt_orig)
    write_ascii(54, 0x9011, off_orig)
    write_ascii(66, 0x9291, sub_sec)
    exif_payload = b"Exif\x00\x00" + bytes(tiff[:cursor])
    app1 = b"\xff\xe1" + struct.pack(">H", len(exif_payload) + 2) + exif_payload
    parts = [b"\xff\xd8"]
    if prepend_malformed_app1:
        bad_payload = b"Exif\x00\x00BAD_TIFF_HEADER!"
        parts.append(b"\xff\xe1" + struct.pack(">H", len(bad_payload) + 2) + bad_payload)
    parts.extend([app1, b"\xff\xd9"])
    return b"".join(parts)


def test_safe_zip_and_exif_parity_and_audit_regressions() -> None:
    clean_zip = _build_synthetic_zip(
        [
            {"name": "scan_01/images/Image_000001.jpg", "compressed_size": 5000, "uncompressed_size": 5100, "compression_method": 8},
            {"name": "scan_01/cameras/per_frame_intrinsics.json", "compressed_size": 200, "uncompressed_size": 400, "compression_method": 8},
            {"name": "__macosx/scan_01/._Image_000001.jpg", "compressed_size": 120, "uncompressed_size": 120},
            {"name": "scan_01/.ds_store", "compressed_size": 100, "uncompressed_size": 100},
        ]
    )
    res = inspect_safe_zip_archive(clean_zip, known_root_dirs=["images", "cameras"])
    assert res["ok"] is True
    assert res["data"]["wrapper_folder"] == "scan_01"
    assert len(res["data"]["entries"]) == 2
    assert len(res["data"]["skipped"]) == 2

    hostile = _build_synthetic_zip(
        [
            {"name": "../etc/passwd"},
            {"name": "images/darwin_link.jpg", "version_made_by": (19 << 8) | 20, "external_attr": 0o120777 << 16},
            {"name": "images/secret.jpg", "gp_flag": 0x01},
            {"name": "images/lzma.jpg", "compression_method": 14},
            {"name": "images/bomb.bin", "compressed_size": 2048, "uncompressed_size": 2 * 1024 * 1024, "compression_method": 8},
            {"name": "images/caf\u00e9.jpg"},
            {"name": "images/cafe\u0301.JPG"},
        ]
    )
    bad = inspect_safe_zip_archive(hostile)
    assert bad["ok"] is False
    codes = {i["code"] for i in bad["error"]["details"]["issues"]}
    assert {
        "ZIP_UNSAFE_PATH",
        "ZIP_SYMLINK",
        "ZIP_ENCRYPTED",
        "ZIP_UNSUPPORTED_COMPRESSION",
        "ZIP_COMPRESSION_RATIO",
        "ZIP_DUPLICATE_ENTRY",
    }.issubset(codes)

    # Audit B1 regressions: unresolved Zip64 sentinel, Info-ZIP 0x7075, LFH spoofing, archive-wide ratio
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/a.jpg", "unresolved_zip64": True}]))["error"]["details"]["issues"][0]["code"] == "ZIP_INVALID"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/safe.jpg", "infozip_unicode_path": "../../etc/pwn"}]))["error"]["details"]["issues"][0]["code"] == "ZIP_UNSAFE_PATH"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/safe.jpg", "lfh_name": "../evil.jpg"}]))["error"]["details"]["issues"][0]["code"] == "ZIP_UNSAFE_PATH"

    # Phase 4 Delta B1 regressions: LFH 0x7075 smuggling, duplicate 0x7075 shadowing, duplicate 0x0001, trailing extra, LFH size mismatch
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/safe.jpg", "lfh_infozip_unicode_path": "../../etc/evil.jpg"}]))["error"]["details"]["issues"][0]["code"] == "ZIP_UNSAFE_PATH"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/safe.jpg", "infozip_unicode_paths": ["../../evil.jpg", "images/safe.jpg"]}]))["error"]["details"]["issues"][0]["code"] == "ZIP_UNSAFE_PATH"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/z64.jpg", "compressed_size": 100, "uncompressed_size": 200, "zip64_entry": True, "duplicate_zip64": True}], zip64=True))["error"]["details"]["issues"][0]["code"] == "ZIP_INVALID"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/trail.jpg", "trailing_extra_bytes": True}]))["error"]["details"]["issues"][0]["code"] == "ZIP_INVALID"
    assert inspect_safe_zip_archive(_build_synthetic_zip([{"name": "images/tampered.jpg", "compressed_size": 100, "uncompressed_size": 200, "lfh_uncompressed_size": 9999}]))["error"]["details"]["issues"][0]["code"] == "ZIP_INVALID"

    z64 = _build_synthetic_zip(
        [{"name": "images/Image_000001.jpg", "compressed_size": 10_000, "uncompressed_size": 12_000, "zip64_entry": True}],
        zip64=True,
    )
    assert inspect_safe_zip_archive(z64)["ok"] is True
    assert DEFAULT_SAFE_ZIP_LIMITS["max_compression_ratio"] == 100.0

    le = read_jpeg_capture_exif(_build_synthetic_exif_jpeg(little_endian=True, orientation=1, prepend_malformed_app1=True, exif_ptr_type=13), max_head_bytes=0)
    assert le["has_exif"] is True and le["orientation"] == 1
    expected_le = float(calendar.timegm((2026, 12, 2, 18, 15, 30, 0, 0, 0))) + 0.25
    assert abs(le["capture_timestamp_seconds"] - expected_le) < 1e-6
    assert read_jpeg_capture_exif(_build_synthetic_exif_jpeg(orientation=42, orientation_count=3))["orientation"] is None
    assert read_jpeg_capture_exif(_build_synthetic_exif_jpeg(dt_orig="0050:01:01 00:00:00"))["capture_timestamp_seconds"] is None
    assert read_jpeg_capture_exif(_build_synthetic_exif_jpeg(dt_orig="2026:02:30 10:15:30"))["capture_timestamp_seconds"] is None


def test_rate_limiter_refund_lru_and_tiers_parity() -> None:
    now = [1_000_000.0]
    rl = create_rate_limiter(max_requests=10, window_ms=10_000, max_keys=2, now_fn=lambda: now[0])
    assert rl.consume("u1", 6)["remaining"] == 4
    rej = rl.consume("u1", 5)
    assert rej["allowed"] is False and rej["remaining"] == 4

    # LRU refresh keeps u1 alive when u3 evicts u2
    rl.consume("u2", 1)
    rl.consume("u1", 1)
    rl.consume("u3", 1)
    assert rl.consume("u1", 1)["remaining"] == 2

    # Non-finite now_fn does not crash math.ceil
    nan_rl = create_rate_limiter(max_requests=2, window_ms=10_000, now_fn=lambda: float("nan"))
    assert nan_rl.consume("u-nan")["allowed"] is True

    with pytest.raises(ValueError, match="Unknown parent rate-limit tier"):
        create_tiered_rate_limiter(tiers={"general": {"max": 60}, "create": {"max": 10, "parent": "genral"}})

    # Strict boolean parity ("false" string must NOT enable refunds) & None coalescing for max_requests/max
    strict_tiered = create_tiered_rate_limiter(
        now_fn=lambda: now[0],
        tiers={"custom": {"max_requests": None, "max": 5, "refund_on_client_error": "false"}},
    )
    c_strict = strict_tiered.consume("custom", "k1")
    assert c_strict["limit"] == 5
    assert c_strict["refund_client_error"](422) == {"refunded_tiers": []}


def test_spatial_capture_geometry_settle_sampler_and_suitability_parity() -> None:
    arkit_w_from_c = [
        [0, 0, 1, 2],
        [0, 1, 0, 1],
        [-1, 0, 0, 3],
        [0, 0, 0, 1],
    ]
    cv_c_from_w = arkit_world_from_camera_to_opencv(arkit_w_from_c)
    intr = {"fx_px": 1000, "fy_px": 1000, "cx_px": 960, "cy_px": 720}
    proj = project_world_point_to_pixel([-2, 1.5, 2], cv_c_from_w, intr)
    assert proj["in_front"] is True and abs(proj["pixel"][0] - 1210.0) < 1e-6

    with pytest.raises(ValueError, match="finite 4x4"):
        project_world_point_to_pixel([0, 0, 1], [["nan", 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], intr)  # type: ignore[list-item]

    # Pure roll rotation via rotation_matrix + backwards timestamp & NaN pose rejection
    id_rot = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
    roll90 = [[0, -1, 0], [1, 0, 0], [0, 0, 1]]
    sampler = create_continuous_scan_sampler(max_frames=5)
    assert sampler.evaluate(timestamp_s=0.0, position=[0, 0, 0], rotation_matrix=id_rot)["accept"] is True
    rolled = sampler.evaluate(timestamp_s=0.2, position=[0, 0, 0], rotation_matrix=roll90)
    assert rolled["accept"] is True and rolled["reason"] == "rotation_delta"
    assert sampler.evaluate(timestamp_s=0.1, position=[1, 0, 0])["reason"] == "non_monotonic_timestamp"
    assert sampler.evaluate(timestamp_s=0.5, position=[1, 0, 0], forward_vector=[float("nan"), 0, 1])["reason"] == "invalid_pose"

    # Settle gate: settle_seconds=0 returns settled=False on gap reset, NaN rejected, reset() clears discontinuity_count
    zero_gate = create_tracking_settle_gate(settle_seconds=0.0, max_frame_gap_seconds=0.5)
    assert zero_gate.observe(timestamp_s=0.0, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)["settled"] is True
    assert zero_gate.observe(timestamp_s=1.0, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)["settled"] is False
    assert zero_gate.observe(timestamp_s=1.1, tracking_normal=True, position=[float("nan"), 0, 0])["reason"] == "invalid_pose"

    gate = create_tracking_settle_gate(settle_seconds=0.5, max_linear_speed_mps=5.0)
    gate.observe(timestamp_s=0.0, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)
    gate.observe(timestamp_s=0.1, tracking_normal=True, position=[20, 0, 0], rotation_matrix=id_rot)
    assert gate.snapshot()["discontinuity_count"] == 1
    gate.reset()
    assert gate.snapshot()["discontinuity_count"] == 0

    # validate_camera_trajectory string guard, world_from_camera convention & TIMESTAMP_COUNT_MISMATCH
    assert validate_camera_trajectory("abcd")["issues"][0]["code"] == "TRAJECTORY_EMPTY"  # type: ignore[arg-type]
    c10, s10 = math.cos(math.pi / 18), math.sin(math.pi / 18)
    wfc1 = [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    wfc2 = [[c10, 0, s10, 10], [0, 1, 0, 0], [-s10, 0, c10, 0], [0, 0, 0, 1]]
    assert validate_camera_trajectory([wfc1, wfc2], timestamps_seconds=[0.0, 0.05], pose_convention="world_from_camera")["ok"] is True
    ts_bad = validate_camera_trajectory([wfc1, wfc2], timestamps_seconds=[0.0])
    assert ts_bad["ok"] is False and any(i["code"] == "TIMESTAMP_COUNT_MISMATCH" for i in ts_bad["issues"])

    with pytest.raises(ValueError, match="non-negative"):
        estimate_motion_blur_pixels(fx_px=1000, coach_threshold_px=float("nan"))

    assert SPATIAL_CAPTURE_DEFAULTS["drop_blur_px"] == 64.0
    strict = evaluate_input_suitability_gate({"has_watermark_or_label": True}, skip=False, error_on_fail=True)
    assert strict["ok"] is False and strict["status_code"] == 422
    assert opencv_point_to_y_up_world([1.5, -2.0, 3.0]) == [1.5, 2.0, -3.0]
    assert opencv_camera_from_world_to_y_up_viewer(cv_c_from_w)[3] == [0.0, 0.0, 0.0, 1.0]

    # Phase 4 Delta B3 regressions: strict bool/numeric rejection, SO(3) rotation check, zero forward_vector, out-of-order dt<=0, negative sampler thresholds & NaN max_blur_px
    with pytest.raises(ValueError, match="positive finite"):
        estimate_motion_blur_pixels(fx_px=True)  # type: ignore[arg-type]
    zero_rot = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    reflect_rot = [[-1, 0, 0], [0, 1, 0], [0, 0, 1]]
    assert sampler.evaluate(timestamp_s=0.6, position=[1, 0, 0], rotation_matrix=zero_rot)["reason"] == "invalid_pose"
    assert sampler.evaluate(timestamp_s=0.7, position=[1, 0, 0], rotation_matrix=reflect_rot)["reason"] == "invalid_pose"
    assert sampler.evaluate(timestamp_s=0.8, position=[1, 0, 0], forward_vector=[0, 0, 0])["reason"] == "invalid_pose"
    assert sampler.evaluate(timestamp_s=0.9, position=[1, 0, 0], tracking_normal="yes")["reason"] == "tracking_not_normal"  # type: ignore[arg-type]

    # Negative ContinuousScanSampler thresholds fall back to defaults (matching JS)
    neg_sampler = create_continuous_scan_sampler(min_translation_delta_m=-5.0, min_rotation_delta_deg=-10.0)
    assert neg_sampler.evaluate(timestamp_s=0.0, position=[0, 0, 0])["accept"] is True
    assert neg_sampler.evaluate(timestamp_s=0.1, position=[0.01, 0, 0])["accept"] is False

    # Out-of-order late frame must NOT regress settle gate last_ts high-water mark
    ooo_gate = create_tracking_settle_gate(settle_seconds=0.5, max_frame_gap_seconds=0.5)
    ooo_gate.observe(timestamp_s=1.0, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)
    ooo_gate.observe(timestamp_s=1.2, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)
    assert ooo_gate.observe(timestamp_s=0.5, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)["reason"] == "non_monotonic_timestamp"
    assert ooo_gate.observe(timestamp_s=1.55, tracking_normal=True, position=[0, 0, 0], rotation_matrix=id_rot)["settled"] is True
    assert ooo_gate.observe(timestamp_s=1.6, tracking_normal=True, position=[0, 0, 0], rotation_matrix=zero_rot)["reason"] == "invalid_pose"

    # NaN max_blur_px falls back cleanly to default 64.0 px
    blur_nan = evaluate_input_suitability_gate({"blur_px": 70.0}, skip=False, max_blur_px=float("nan"))
    assert blur_nan["passed"] is False and any(i["code"] == "low_quality" for i in blur_nan["issues"])
