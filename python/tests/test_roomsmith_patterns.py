from __future__ import annotations

import math
from types import MappingProxyType

import pytest

import krusch_toolkit
from krusch_toolkit.quality_gates import (
    BATCH_RENDER_GATE_CODES,
    DEFAULT_STRUCTURAL_DESIGN_AXES,
    PilotSpendBatchGate,
    SPATIAL_GROUNDING_DEFAULTS,
    VALID_BATCH_RENDER_GATES,
    audit_spatial_layout_containment,
    compile_spatial_camera_prompt,
    compile_spatial_room_model,
    create_pilot_spend_batch_gate,
    evaluate_structural_axes_diversity,
    project_plan_point_to_svg,
    validate_render_batch_dry_run,
)


def test_root_exports_roomsmith_patterns() -> None:
    expected = [
        "SPATIAL_GROUNDING_DEFAULTS",
        "compile_spatial_room_model",
        "project_plan_point_to_svg",
        "audit_spatial_layout_containment",
        "compile_spatial_camera_prompt",
        "DEFAULT_STRUCTURAL_DESIGN_AXES",
        "evaluate_structural_axes_diversity",
        "BATCH_RENDER_GATE_CODES",
        "VALID_BATCH_RENDER_GATES",
        "validate_render_batch_dry_run",
        "PilotSpendBatchGate",
        "create_pilot_spend_batch_gate",
    ]
    for name in expected:
        assert hasattr(krusch_toolkit, name), f"Missing krusch_toolkit.{name}"
        assert name in krusch_toolkit.__all__, f"Missing {name} in __all__"


def _sheffield_victorian_study_config(*, cw: bool = False) -> dict:
    """
    8-wall Sheffield Victorian study (3.6m x 3.8m) with central chimney breast
    projecting from north wall (`x in [1.2, 2.4]`, `y in [3.45, 3.80]`).
    CCW wall order ensures `w8` is `(0, 3.8) -> (0, 0)` on the west wall.
    """
    pts = [
        [0.0, 0.0],    # w1: (0,0) -> (3.6,0) south wall
        [3.6, 0.0],    # w2: (3.6,0) -> (3.6,3.8) east wall
        [3.6, 3.8],    # w3: (3.6,3.8) -> (2.4,3.8) right alcove back
        [2.4, 3.8],    # w4: (2.4,3.8) -> (2.4,3.45) chimney right return
        [2.4, 3.45],   # w5: (2.4,3.45) -> (1.2,3.45) chimney breast face
        [1.2, 3.45],   # w6: (1.2,3.45) -> (1.2,3.8) chimney left return
        [1.2, 3.8],    # w7: (1.2,3.8) -> (0,3.8) left alcove back
        [0.0, 3.8],    # w8: (0,3.8) -> (0,0) west wall
    ]
    if cw:
        pts = [pts[0], *reversed(pts[1:])]
    return {
        "name": "Sheffield Victorian Study",
        "units": "m",
        "ceilingHeight": 2.85,
        "points": pts,
        "wallNames": (
            {
                "w1": "South entrance wall",
                "w2": "East garden wall",
                "w3": "Right alcove back",
                "w4": "Chimney right return",
                "w5": "Chimney breast face",
                "w6": "Chimney left return",
                "w7": "Left alcove back",
                "w8": "West flank wall",
            }
            if not cw
            else {}
        ),
        "openings": (
            [
                {"tag": "D1", "type": "door", "wall": "w1", "pos": 0.65, "width": 0.85, "sill": 0.0, "head": 2.05},
                {"tag": "W1", "type": "window", "wall": "w2", "pos": 1.90, "width": 1.20, "sill": 0.85, "head": 2.25},
            ]
            if not cw
            else []
        ),
        "features": (
            [
                {"tag": "FP1", "kind": "fireplace", "wall": "w5", "pos": 0.60, "width": 0.90, "z": 0.0, "height": 1.15},
            ]
            if not cw
            else []
        ),
        "mustAppear": ["Cast-iron fireplace hearth", "Fitted alcove shelving"],
        "shellNotes": ["Original plaster cornice", "Deep timber skirting"],
        "confirmed": True,
    }


# ============================================================================
# Pattern 1: Spatial Room Grounding, Polygon Containment & Camera Prompts
# ============================================================================


def test_spatial_defaults_and_constants_are_immutable() -> None:
    assert isinstance(SPATIAL_GROUNDING_DEFAULTS, MappingProxyType)
    assert SPATIAL_GROUNDING_DEFAULTS["min_wall_run"] == 0.05
    assert SPATIAL_GROUNDING_DEFAULTS["wall_proximity_tol"] == 0.12
    assert SPATIAL_GROUNDING_DEFAULTS["tight_room_threshold"] == 4.0
    assert SPATIAL_GROUNDING_DEFAULTS["boundary_tol"] == 0.01
    assert SPATIAL_GROUNDING_DEFAULTS["collision_tol"] == 0.02
    with pytest.raises(TypeError):
        SPATIAL_GROUNDING_DEFAULTS["min_wall_run"] = 0.99  # type: ignore[index]


def test_sheffield_study_room_model_normals_and_solid_walls() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())
    assert room["winding"] == "ccw"
    # 3.6 * 3.8 - 1.2 * 0.35 = 13.68 - 0.42 = 13.26
    assert room["area"] == pytest.approx(13.26)
    assert room["bbox"] == {"min_x": 0.0, "min_y": 0.0, "max_x": 3.6, "max_y": 3.8}
    assert room["narrow_dim"] == pytest.approx(3.6)
    assert room["long_dim"] == pytest.approx(3.8)
    assert room["solid_wall_ids"] == ["w3", "w4", "w5", "w6", "w7", "w8"]

    by_id = {w["id"]: w for w in room["walls"]}
    # Convex outer walls point inward
    assert by_id["w1"]["inward"] == pytest.approx([0.0, 1.0])
    assert by_id["w2"]["inward"] == pytest.approx([-1.0, 0.0])
    assert by_id["w8"]["p0"] == [0.0, 3.8]
    assert by_id["w8"]["p1"] == [0.0, 0.0]
    assert by_id["w8"]["inward"] == pytest.approx([1.0, 0.0])
    # Concave chimney returns point into their respective alcoves, NOT into masonry!
    assert by_id["w4"]["inward"] == pytest.approx([1.0, 0.0])
    assert by_id["w5"]["inward"] == pytest.approx([0.0, -1.0])
    assert by_id["w6"]["inward"] == pytest.approx([-1.0, 0.0])

    # CW winding also produces true interior inward normals
    room_cw = compile_spatial_room_model(_sheffield_victorian_study_config(cw=True))
    assert room_cw["winding"] == "cw"
    assert room_cw["area"] == pytest.approx(13.26)
    # In CW order, w1 goes (0,0) -> (0,3.8), so inward normal must still be (+1, 0)
    assert room_cw["walls"][0]["inward"] == pytest.approx([1.0, 0.0])


def test_shape_constructors_and_validation_rejections() -> None:
    rect = compile_spatial_room_model({"shape": "rectangle", "width": 4.2, "depth": 5.0})
    assert len(rect["walls"]) == 4
    assert rect["area"] == pytest.approx(21.0)

    alc = compile_spatial_room_model(
        {
            "shape": "rectangle_with_alcove",
            "width": 3.6,
            "depth": 3.45,
            "alcove_width": 1.2,
            "alcove_depth": 0.35,
            "alcove_offset": 1.2,
        }
    )
    assert len(alc["walls"]) == 8
    assert alc["area"] == pytest.approx(3.6 * 3.45 + 1.2 * 0.35)

    # Rejections: bool, NaN, inf, strings, < 3 walls, degenerate, self-intersecting, bad openings
    with pytest.raises(ValueError):
        compile_spatial_room_model({"shape": "rectangle", "width": True, "depth": 4.0})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"shape": "rectangle", "width": float("nan"), "depth": 4.0})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"shape": "rectangle", "width": float("inf"), "depth": 4.0})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"shape": "rectangle", "width": "3.6", "depth": 4.0})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"points": [[0, 0], [3, 0]], "ceiling_height": 2.7})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"points": [[0, 0], [2, 0], [4, 0]], "ceiling_height": 2.7})
    with pytest.raises(ValueError):
        compile_spatial_room_model({"shape": "rectangle", "width": 3.0, "depth": 3.0, "ceiling_height": 0})
    # Self-intersecting bowtie polygon
    with pytest.raises(ValueError):
        compile_spatial_room_model({"points": [[0, 0], [4, 4], [4, 0], [0, 4]]})
    # Unknown wall ID on opening
    with pytest.raises(ValueError):
        compile_spatial_room_model(
            {
                "shape": "rectangle",
                "width": 4.0,
                "depth": 4.0,
                "openings": [{"tag": "W1", "type": "window", "wall": "w99", "pos": 2.0, "width": 1.0}],
            }
        )
    # Out-of-bounds opening
    with pytest.raises(ValueError):
        compile_spatial_room_model(
            {
                "shape": "rectangle",
                "width": 4.0,
                "depth": 4.0,
                "openings": [{"tag": "W1", "type": "window", "wall": "w1", "pos": 3.8, "width": 1.0}],
            }
        )
    # Overlapping openings on the same wall
    with pytest.raises(ValueError):
        compile_spatial_room_model(
            {
                "shape": "rectangle",
                "width": 4.0,
                "depth": 4.0,
                "openings": [
                    {"tag": "W1", "type": "window", "wall": "w1", "pos": 1.5, "width": 1.0},
                    {"tag": "W2", "type": "window", "wall": "w1", "pos": 2.2, "width": 1.0},
                ],
            }
        )


def test_sheffield_chimney_breast_containment_and_alcove_bookcases() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())

    # 1. Rejects furniture placed directly inside the chimney breast masonry (1.5, 3.50, 0.5, 0.25)
    inside_chimney = audit_spatial_layout_containment(
        room,
        [{"label": "PhantomCabinet", "x": 1.5, "y": 3.50, "w": 0.5, "d": 0.25}],
    )
    assert inside_chimney["valid"] is False
    assert any(
        d["code"] == "OUTSIDE_ROOM_POLYGON" and d["item"] == "PhantomCabinet"
        for d in inside_chimney["defects"]
    )

    # 2. Rejects wide bookcase (0.5, 3.55, 2.4, 0.20) bridging across the chimney breast
    #    even though all 4 corners lie inside the left & right alcoves!
    bridging_bookcase = audit_spatial_layout_containment(
        room,
        [{"label": "BridgingBookcase", "x": 0.5, "y": 3.55, "w": 2.4, "d": 0.20, "h": 2.1}],
    )
    assert bridging_bookcase["valid"] is False
    assert any(
        d["code"] == "OUTSIDE_ROOM_POLYGON" and d["item"] == "BridgingBookcase"
        for d in bridging_bookcase["defects"]
    )

    # 3. Also rejects a thin rail bridging across the chimney breast whose center is NOT checked alone
    #    or asymmetric shelf where corners are in alcoves
    thin_bridge = audit_spatial_layout_containment(
        room,
        [{"label": "ThinPictureRail", "x": 0.8, "y": 3.60, "w": 2.0, "d": 0.08, "z": 1.8, "h": 0.05}],
    )
    assert thin_bridge["valid"] is False
    assert any(d["code"] == "OUTSIDE_ROOM_POLYGON" for d in thin_bridge["defects"])

    # 4. Passes left and right fitted alcove bookcases cleanly!
    valid_alcoves = audit_spatial_layout_containment(
        room,
        [
            {"label": "LeftAlcoveBookcase", "x": 0.05, "y": 3.48, "w": 1.10, "d": 0.32, "h": 2.2},
            {"label": "RightAlcoveBookcase", "x": 2.45, "y": 3.48, "w": 1.10, "d": 0.32, "h": 2.2},
        ],
    )
    assert valid_alcoves["valid"] is True
    assert valid_alcoves["defects"] == []
    attrs_by_label = {a["label"]: a for a in valid_alcoves["wall_attributions"]}
    assert attrs_by_label["LeftAlcoveBookcase"]["wall_id"] == "w7"
    assert attrs_by_label["RightAlcoveBookcase"]["wall_id"] == "w3"


def test_grazing_corner_rejection_and_right_handed_elevation_on_w8() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())

    # Item grazing chimney breast face w5 (x in [1.2, 2.4], y=3.45) by only 0.03m (< 0.05 min_wall_run)
    # while > 0.12m from all other walls: must NOT be attributed to w5!
    grazing = audit_spatial_layout_containment(
        room,
        [{"label": "GrazingStool", "x": 0.83, "y": 2.95, "w": 0.40, "d": 0.45, "h": 0.45}],
    )
    assert grazing["valid"] is True
    assert grazing["wall_attributions"] == []

    # Right-handed interior elevation chirality on w8 ((0, 3.8) -> (0, 0)):
    # Place credenza against w8 centered at y=3.4 (y in [3.1, 3.7], length of w8 = 3.8).
    # An interior observer facing w8 looks West (-X), so South (y=0) is LEFT and North (y=3.8) is RIGHT!
    w8_audit = audit_spatial_layout_containment(
        room,
        [{"label": "NorthEndCredenza", "x": 0.02, "y": 3.10, "w": 0.42, "d": 0.60, "h": 0.80}],
    )
    assert w8_audit["valid"] is True
    assert len(w8_audit["wall_attributions"]) == 1
    attr = w8_audit["wall_attributions"][0]
    assert attr["wall_id"] == "w8"
    assert attr["wall_u_start"] == pytest.approx(0.10)
    assert attr["run"] == pytest.approx(0.60)
    # Right-handed fix: interior_left_offset = 3.8 - (0.10 + 0.60) = 3.10 (> 1.9 midpoint!)
    # Spec §2 parity: interior_right_offset = interior_left_offset + run = 3.70
    assert attr["interior_left_offset"] == pytest.approx(3.10)
    assert attr["interior_right_offset"] == pytest.approx(3.70)
    assert attr["interior_left_offset"] > 3.8 / 2.0

    # Verify camera prompt facing w8 agrees that North wall w7 (near y=3.4..3.8) is on RIGHT!
    cam_w8 = compile_spatial_camera_prompt(
        room,
        {"id": "face-west", "from": [2.4, 1.9], "lookAt": [0.0, 1.9], "camera": "35mm eye-level"},
    )
    assert "w8" in cam_w8["sides"]["AHEAD"]
    assert "w7" in cam_w8["sides"]["RIGHT"]
    assert "w1" in cam_w8["sides"]["LEFT"]


def test_collisions_rotated_obb_rugs_inside_and_opening_blocked() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())

    # Rug (allow_floor_overlay=True, h=0.02 <= 0.05) under desk + wall shelf above desk + drawer inside=True -> valid
    clean_stack = audit_spatial_layout_containment(
        room,
        [
            {"label": "WoolRug", "x": 0.8, "y": 1.2, "w": 2.0, "d": 1.6, "z": 0.0, "h": 0.02, "allowFloorOverlay": True},
            {"label": "OakDesk", "x": 1.1, "y": 1.5, "w": 1.4, "d": 0.75, "z": 0.0, "h": 0.75, "rotationDeg": 15.0},
            {"label": "DeskInsert", "x": 1.2, "y": 1.6, "w": 0.4, "d": 0.4, "z": 0.55, "h": 0.15, "inside": True},
            {"label": "HighPendant", "x": 1.4, "y": 1.6, "w": 0.5, "d": 0.5, "z": 2.1, "h": 0.4},
        ],
    )
    assert clean_stack["valid"] is True

    # Tall item claiming allow_floor_overlay=True (h=0.80 > 0.05) MUST still collide!
    bad_overlay = audit_spatial_layout_containment(
        room,
        [
            {"label": "DeskA", "x": 1.0, "y": 1.5, "w": 1.2, "d": 0.7, "h": 0.75, "rotation_deg": 25.0},
            {"label": "FakeRug", "x": 1.2, "y": 1.6, "w": 0.8, "d": 0.6, "h": 0.80, "allow_floor_overlay": True},
        ],
    )
    assert bad_overlay["valid"] is False
    assert any(d["code"] == "ITEM_COLLISION" for d in bad_overlay["defects"])

    # Blocking door D1 on w1 (pos=0.65, width=0.85 -> [0.225, 1.075]) triggers OPENING_BLOCKED,
    # while placing desk in front of window W1 on w2 is allowed!
    blocked_door = audit_spatial_layout_containment(
        room,
        [
            {"label": "HallChest", "x": 0.40, "y": 0.02, "w": 0.80, "d": 0.45, "h": 0.85},
            {"label": "WindowDesk", "x": 2.95, "y": 1.40, "w": 0.60, "d": 1.10, "h": 0.75},
        ],
    )
    assert blocked_door["valid"] is False
    codes = [(d["code"], d["item"]) for d in blocked_door["defects"]]
    assert ("OPENING_BLOCKED", "HallChest") in codes
    assert all(item_name != "WindowDesk" for _, item_name in codes)


def test_svg_projection_inverts_y_preserving_chirality() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())
    # NW corner (0, 3.8) -> top-left margin (80, 80)
    nw = project_plan_point_to_svg(room, [0.0, 3.8])
    # SE corner (3.6, 0.0) -> bottom-right (80 + 360, 80 + 380) = (440, 460)
    se = project_plan_point_to_svg(room, [3.6, 0.0], {"scale": 100, "marginLeft": 80, "marginTop": 80})
    assert nw == {"x": 80.0, "y": 80.0}
    assert se == {"x": 440.0, "y": 460.0}
    # Left alcove (x=0.6) has smaller SVG x than right alcove (x=3.0), while north (y=3.7) has smaller SVG y than south (y=0.2)
    left_alc = project_plan_point_to_svg(room, [0.6, 3.7], scale=50.0, margin_left=20.0, margin_top=10.0)
    right_alc = project_plan_point_to_svg(room, [3.0, 3.7], scale=50.0, margin_left=20.0, margin_top=10.0)
    assert left_alc["x"] < right_alc["x"]
    assert left_alc["y"] == pytest.approx(15.0)

    with pytest.raises(ValueError):
        project_plan_point_to_svg(room, [True, 1.0])
    with pytest.raises(ValueError):
        project_plan_point_to_svg(room, [1.0, 1.0], scale=0.0)


def test_camera_prompt_compiler_sides_scale_and_scene_conflicts() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())

    # View 1: Looking West from near East window W1 -> W1 is on w2 BEHIND the camera!
    west_view = compile_spatial_camera_prompt(
        room,
        {
            "id": "v-west",
            "from": [3.2, 1.9],
            "look_at": [0.2, 1.9],
            "camera": "28mm f/4",
            "scene": "Bright afternoon sunlight streaming through the window in frame.",
        },
    )
    assert west_view["is_tight_room"] is True
    assert "TIGHT ROOM SCALE GUARD" in west_view["scale_block"]
    assert "SOLID WALL INVARIANT" in west_view["solid_clause"]
    assert "Cast-iron fireplace hearth" in west_view["must_appear_block"]
    assert west_view["visible_window_tags"] == []
    assert len(west_view["scene_conflicts"]) >= 1
    assert west_view["scene_conflicts"][0]["code"] == "PHANTOM_VISIBLE_WINDOW"

    # View 2: Looking North from South wall -> W1 on w2 (RIGHT) IS visible; denying windows conflicts!
    north_denied = compile_spatial_camera_prompt(
        room,
        {
            "id": "v-north",
            "from": [1.8, 0.4],
            "lookAt": [1.8, 3.4],
            "scene": "A dark windowless bunker interior with zero windows.",
        },
    )
    assert north_denied["visible_window_tags"] == ["W1"]
    assert any(c["code"] == "VISIBLE_WINDOW_DENIED" for c in north_denied["scene_conflicts"])

    # Generous room (>= 4.0m narrow_dim) gets generous scale block and clean scene has 0 conflicts
    generous_room = compile_spatial_room_model({"shape": "rectangle", "width": 5.2, "depth": 6.8})
    gen_view = compile_spatial_camera_prompt(
        generous_room,
        {
            "id": "v-gen",
            "from": [2.6, 0.6],
            "look_at": [2.6, 6.0],
            "scene": "Warm lamp-lit evening salon without windows in frame.",
        },
    )
    assert gen_view["is_tight_room"] is False
    assert "GENEROUS ROOM SCALE" in gen_view["scale_block"]
    assert gen_view["scene_conflicts"] == []


# ============================================================================
# Pattern 2: Structural k-of-N Axes Diversity Matrix Gate
# ============================================================================


def test_structural_axes_diversity_passes_and_catches_colourway_clones() -> None:
    assert DEFAULT_STRUCTURAL_DESIGN_AXES == (
        "plan",
        "ceiling",
        "floor",
        "seating",
        "storage",
        "lighting",
        "programme",
    )

    dir_a = {
        "id": "01-library",
        "budgetTier": "lean",
        "axes": {
            "plan": "Perimeter wall shelving with central reading table",
            "ceiling": "Matte limewash plaster ceiling with original cornice",
            "floor": "Oiled wide-plank European oak floorboards",
            "seating": "Two upright saddle-leather library armchairs by hearth",
            "storage": "Full-height painted MDF alcove bookcases",
            "lighting": "Brass library sconces and shaded table lamp",
            "programme": "Quiet single-reader study and book archive",
        },
    }
    dir_b = {
        "id": "02-salon",
        "budget_tier": "mid",
        "axes": {
            "plan": "Floating diagonal desk facing garden window",
            "ceiling": "Acoustic timber slat coffered ceiling",
            "floor": " Herringbone reclaimed parquet with sisal border",
            "seating": "Deep upholstered daybed along west flank wall",
            "storage": "Low credenza and floating oak ledges",
            "lighting": "Recessed perimeter cove wash and sculptural pendant",
            "programme": "Collaborative client consultation studio",
        },
    }
    res_pass = evaluate_structural_axes_diversity(
        [dir_a, dir_b],
        {"requiredBudgetTiers": ["lean", "mid"]},
    )
    assert res_pass["valid"] is True
    assert res_pass["min_differing_axes"] == 4
    assert res_pass["pair_results"][0]["diff_count"] == 7
    assert res_pass["near_duplicates"] == []
    assert res_pass["missing_axes"] == []
    assert res_pass["missing_budget_tiers"] == []

    # Colourway clone of dir_a that rewords only colours on 6 axes (high Jaccard >= 0.72) and changes 1 axis
    dir_a_clone = {
        "id": "03-green-clone",
        "budget_tier": "lean",
        "axes": {
            "plan": "Perimeter wall shelving with central reading table",
            "ceiling": "Green limewash plaster ceiling with original cornice",
            "floor": "Dark oiled wide-plank European oak floorboards",
            "seating": "Two upright tan-leather library armchairs by hearth",
            "storage": "Full-height green MDF alcove bookcases",
            "lighting": "Bronze library sconces and shaded table lamp",
            "programme": "Dedicated music listening room with vinyl rig",
        },
    }
    res_dup = evaluate_structural_axes_diversity(
        [dir_a, dir_a_clone],
        {"required_budget_tiers": ["lean", "stretch"]},
    )
    assert res_dup["valid"] is False
    assert len(res_dup["near_duplicates"]) == 1
    assert res_dup["near_duplicates"][0]["a"] == "01-library"
    assert res_dup["near_duplicates"][0]["b"] == "03-green-clone"
    assert res_dup["near_duplicates"][0]["diff_count"] < 4
    assert res_dup["missing_budget_tiers"] == ["stretch"]


def test_missing_axes_never_count_as_differing() -> None:
    cand_complete = {
        "id": "d1",
        "axes": {ax: f"Concrete specification for {ax} alpha" for ax in DEFAULT_STRUCTURAL_DESIGN_AXES},
    }
    cand_incomplete = {
        "id": "d2",
        "axes": {
            "plan": "Concrete specification for plan alpha",
            "ceiling": "Concrete specification for ceiling alpha",
            "floor": "Concrete specification for floor alpha",
            # 4 axes missing/blank — must NOT count as 4 differing axes!
            "seating": "   ",
        },
    }
    res = evaluate_structural_axes_diversity([cand_complete, cand_incomplete])
    assert res["valid"] is False
    assert len(res["missing_axes"]) == 4
    assert res["pair_results"][0]["diff_count"] == 0
    assert res["pair_results"][0]["distinct"] is False

    with pytest.raises(ValueError):
        evaluate_structural_axes_diversity([cand_complete], {"similarity_threshold": True})
    with pytest.raises(ValueError):
        evaluate_structural_axes_diversity([cand_complete], {"min_differing_axes": float("nan")})


# ============================================================================
# Pattern 3: Pilot-First & Spend-Ceiling Batch Render Gate + Dry-Run Preflight
# ============================================================================


def test_validate_render_batch_dry_run_preflight_and_quotas() -> None:
    directions = [{"id": f"{i:02d}"} for i in range(1, 7)]  # 6 directions
    views = [
        {
            "id": f"v{j}",
            "camera": "35mm architectural",
            "from": [1.8, 0.4],
            "lookAt": [1.8, 3.4],
            "drawings": ["{dir}-plan.png"],
            "photos": ["site-north.jpg"],
        }
        for j in range(1, 9)  # 8 views -> 48 images (> 45 free quota window!)
    ]
    avail_drawings = ["shell-plan.png", *[f"{i:02d}-plan.png" for i in range(1, 6)]]  # 06 falls back to shell!
    dry = validate_render_batch_dry_run(
        {
            "directions": directions,
            "views": views,
            "available_drawings": avail_drawings,
            "available_photos": ["site-north.jpg"],
            "room_confirmed": False,
            "backend": "codex",
            "free_quota_per_window": 45,
        }
    )
    assert dry["valid"] is True
    assert dry["total_views"] == 48
    assert dry["ready_views"] == 48
    assert dry["error_count"] == 0
    # 48 UNCONFIRMED_DIMENSIONS + 8 SHELL_DRAWING_FALLBACK on direction "06" = 56 warnings
    assert dry["warning_count"] == 56
    assert dry["forecast"] == {
        "backend": "codex",
        "is_free": True,
        "total_images": 48,
        "windows_needed": 2,
        "quota_pauses": 1,
        "estimated_cost_usd": 0.0,
        "exceeds_ceiling": False,
    }

    # Broken preflight: missing camera, identical from/look_at, missing drawing & photo, paid ceiling exceeded
    broken = validate_render_batch_dry_run(
        {
            "directions": [{"id": "01"}],
            "views": [
                {
                    "id": "v1",
                    "camera": "",
                    "from": [1.0, 1.0],
                    "look_at": [1.0, 1.0],
                    "drawings": ["01-elev.png"],
                    "photos": ["missing.jpg"],
                }
            ],
            "available_drawings": [],
            "available_photos": [],
            "room_confirmed": True,
            "backend": "imagen-paid",
            "paid_usd_per_image": 0.25,
            "max_spend_usd": 0.20,
            "spent_usd": 0.0,
        }
    )
    assert broken["valid"] is False
    err_codes = {e["code"] for e in broken["view_reports"][0]["errors"]}
    assert err_codes == {
        BATCH_RENDER_GATE_CODES["MISSING_VIEW_CAMERA"],
        BATCH_RENDER_GATE_CODES["MISSING_ORIENTATION_VECTORS"],
        BATCH_RENDER_GATE_CODES["MISSING_REFERENCE_DRAWING"],
        BATCH_RENDER_GATE_CODES["MISSING_REFERENCE_PHOTO"],
    }
    assert broken["forecast"]["exceeds_ceiling"] is True


def test_pilot_spend_batch_gate_lifecycle_spend_and_circuit_breaker() -> None:
    assert VALID_BATCH_RENDER_GATES == (
        "brief",
        "room-model",
        "direction-set",
        "pilot",
        "spend",
        "report",
    )

    gate = create_pilot_spend_batch_gate(
        {
            "defaultBackend": "local",
            "fallbackBackend": "gemini-paid",
            "freeBackends": ["local", "codex"],
            "maxSpendUsd": 0.50,
            "maxConsecutiveFailures": 3,
            "pilotDirectionId": "01",
        }
    )
    assert isinstance(gate, PilotSpendBatchGate)

    tasks = [
        {"directionId": "01", "viewId": "v1", "completed": False},
        {"directionId": "01", "viewId": "v2", "completed": False},
        {"directionId": "02", "viewId": "v1", "completed": False},
        {"directionId": "03", "viewId": "v1", "completed": False},
    ]

    # 1. Blocked before room-model gate approval
    plan0 = gate.plan_batch_todo(tasks)
    assert plan0["ok"] is False
    assert plan0["code"] == BATCH_RENDER_GATE_CODES["ROOM_MODEL_UNAPPROVED"]
    assert plan0["allowed_tasks"] == []

    # 2. Approve room-model -> restricts allowed tasks strictly to pilot direction "01"
    gate.approve_gate("room-model", {"by": "architect", "note": "laser measured"})
    assert gate.is_approved("room-model") is True
    plan1 = gate.plan_batch_todo(tasks)
    assert plan1["ok"] is True
    assert plan1["pilot_restricted"] is True
    assert [t["direction_id"] for t in plan1["allowed_tasks"]] == ["01", "01"]

    # 3. Once pilot direction "01" is complete, directions "02..N" are BLOCKED until "pilot" gate approved!
    tasks_after_pilot = [
        {"direction_id": "01", "view_id": "v1", "completed": True},
        {"direction_id": "01", "view_id": "v2", "completed": True},
        {"direction_id": "02", "view_id": "v1", "completed": False},
        {"direction_id": "03", "view_id": "v1", "completed": False},
    ]
    plan2 = gate.plan_batch_todo(tasks_after_pilot)
    assert plan2["ok"] is False
    assert plan2["code"] == BATCH_RENDER_GATE_CODES["PILOT_UNAPPROVED"]
    assert plan2["allowed_tasks"] == []

    # 4. Paid backend & paid fallback refused without "spend" gate approval
    assert gate.resolve_backend()["ok"] is True
    paid_req = gate.resolve_backend("gemini-paid")
    assert paid_req["ok"] is False
    assert paid_req["code"] == BATCH_RENDER_GATE_CODES["SPEND_GATE_UNAPPROVED"]
    paid_fb = gate.resolve_fallback("local")
    assert paid_fb["ok"] is False
    assert paid_fb["code"] == BATCH_RENDER_GATE_CODES["SPEND_GATE_UNAPPROVED"]

    # 5. Approve "pilot" and "spend" -> full remaining batch and paid fallback unlock; revocation re-locks!
    gate.approve_gate("pilot", by="client", note="pilot looks great")
    gate.approve_gate("spend", by="client", note="approved $0.50 cap")
    plan3 = gate.plan_batch_todo(tasks_after_pilot)
    assert plan3["ok"] is True
    assert plan3["pilot_restricted"] is False
    assert [t["direction_id"] for t in plan3["allowed_tasks"]] == ["02", "03"]
    assert gate.resolve_fallback("local") == {
        "ok": True,
        "backend": "gemini-paid",
        "code": None,
        "reason": None,
    }

    gate.revoke_gate("pilot", reason="re-checking trim")
    assert gate.is_approved("pilot") is False
    assert gate.plan_batch_todo(tasks_after_pilot)["code"] == BATCH_RENDER_GATE_CODES["PILOT_UNAPPROVED"]
    gate.approve_gate("pilot", by="client")

    # 6. Spend ceiling enforcement ($0.50 cap)
    out1 = gate.record_outcome(
        {"direction_id": "02", "view_id": "v1", "ok": True, "cost_usd": 0.30, "backend": "gemini-paid"}
    )
    assert out1["ok"] is True
    assert out1["remaining_budget_usd"] == pytest.approx(0.20)
    out2 = gate.record_outcome(
        {"direction_id": "03", "view_id": "v1", "ok": True, "cost_usd": 0.20, "backend": "gemini-paid"}
    )
    assert out2["ok"] is False
    assert out2["halted_code"] == BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]
    assert gate.resolve_backend("gemini-paid")["code"] == BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]
    assert gate.resolve_fallback("local")["code"] == BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]
    assert gate.plan_batch_todo(tasks_after_pilot)["code"] == BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]

    state = gate.get_state()
    assert state["spent_usd"] == pytest.approx(0.50)
    assert len(state["ledger"]) == 2
    assert len(state["audit_log"]) >= 4


def test_circuit_breaker_and_strict_input_rejections() -> None:
    gate = create_pilot_spend_batch_gate(
        {"initialApprovals": {"room-model": True, "pilot": True}, "maxConsecutiveFailures": 3}
    )
    # No fallback configured -> never invents a paid fallback
    assert gate.resolve_fallback("local")["ok"] is False

    # 2 failures then 1 success resets consecutive_failures
    gate.record_outcome({"direction_id": "01", "view_id": "v1", "ok": False})
    gate.record_outcome({"direction_id": "01", "view_id": "v2", "ok": False})
    reset_res = gate.record_outcome({"direction_id": "01", "view_id": "v1", "ok": True})
    assert reset_res["consecutive_failures"] == 0
    assert reset_res["ok"] is True

    # 3 consecutive failures trips CONSECUTIVE_FAILURES_ABORT
    gate.record_outcome({"direction_id": "02", "view_id": "v1", "ok": False})
    gate.record_outcome({"direction_id": "02", "view_id": "v2", "ok": False})
    trip = gate.record_outcome({"direction_id": "02", "view_id": "v3", "ok": False})
    assert trip["ok"] is False
    assert trip["halted_code"] == BATCH_RENDER_GATE_CODES["CONSECUTIVE_FAILURES_ABORT"]
    assert (
        gate.plan_batch_todo([{"direction_id": "03", "view_id": "v1"}])["code"]
        == BATCH_RENDER_GATE_CODES["CONSECUTIVE_FAILURES_ABORT"]
    )

    # Strict bool / NaN / unknown-gate rejections
    with pytest.raises(ValueError):
        create_pilot_spend_batch_gate({"maxSpendUsd": True})
    with pytest.raises(ValueError):
        create_pilot_spend_batch_gate({"maxSpendUsd": math.nan})
    with pytest.raises(ValueError):
        create_pilot_spend_batch_gate({"maxConsecutiveFailures": False})
    with pytest.raises(ValueError):
        gate.approve_gate("nonexistent-gate")
    with pytest.raises(ValueError):
        gate.record_outcome({"direction_id": "01", "view_id": "v1", "ok": 1})
    with pytest.raises(ValueError):
        gate.record_outcome({"direction_id": "01", "view_id": "v1", "ok": True, "cost_usd": True})
    with pytest.raises(ValueError):
        validate_render_batch_dry_run({"directions": [], "views": [], "paid_usd_per_image": True})
    with pytest.raises(ValueError):
        validate_render_batch_dry_run({"directions": [], "views": [], "max_spend_usd": float("nan")})


# ============================================================================
# Phase-4 Adversarial Audit Regression Suite (Findings #1 - #10)
# ============================================================================


def test_finding1_initial_approvals_false_bypass_and_strict_strings() -> None:
    # CRITICAL: {"approved": False} in initial_approvals must NOT approve the gate!
    gate = create_pilot_spend_batch_gate(
        {
            "defaultBackend": "local",
            "fallbackBackend": "gemini-paid",
            "initialApprovals": {
                "room-model": {"approved": True, "by": "architect", "note": "verified"},
                "spend": {"approved": False},
                "pilot": {"approved": False, "by": "", "note": "revoked earlier"},
            },
        }
    )
    assert gate.is_approved("room-model") is True
    assert gate.is_approved("spend") is False
    assert gate.is_approved("pilot") is False
    assert gate.resolve_backend("gemini-paid")["code"] == BATCH_RENDER_GATE_CODES["SPEND_GATE_UNAPPROVED"]

    # Default 'by' is "client" and default 'note' is ""
    gate_def = create_pilot_spend_batch_gate({"initial_approvals": {"brief": True, "report": {}}})
    st = gate_def.get_state()["approvals"]
    assert st["brief"] == {"approved": True, "by": "client", "note": ""}
    assert st["report"] == {"approved": True, "by": "client", "note": ""}

    # Non-bool 'approved' in meta must raise ValueError
    for bad_approved in (0, 1, None, "false", "true", []):
        with pytest.raises(ValueError):
            create_pilot_spend_batch_gate({"initial_approvals": {"spend": {"approved": bad_approved}}})

    # Non-str 'by' or 'note' must raise ValueError (never coerced via str(...))
    for bad_str in (None, True, False, 123, 0, ["x"]):
        with pytest.raises(ValueError):
            create_pilot_spend_batch_gate({"initial_approvals": {"spend": {"by": bad_str}}})
        with pytest.raises(ValueError):
            create_pilot_spend_batch_gate({"initial_approvals": {"spend": {"note": bad_str}}})
        with pytest.raises(ValueError):
            gate.approve_gate("spend", by=bad_str)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            gate.approve_gate("spend", note=bad_str)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            gate.approve_gate("spend", {"note": bad_str})


def test_finding2_pilot_direction_latching_on_completed_tasks_and_record_outcome() -> None:
    # Case A: plan_batch_todo called when all passed pilot tasks are already completed=True (pending == [])
    gate_a = create_pilot_spend_batch_gate({"initialApprovals": {"room-model": True}})
    res_done = gate_a.plan_batch_todo(
        [
            {"direction_id": "01", "view_id": "v1", "completed": True},
            {"direction_id": "01", "view_id": "v2", "completed": True},
        ]
    )
    assert res_done["ok"] is True
    assert res_done["allowed_tasks"] == []
    assert gate_a.get_state()["pilot_direction_id"] == "01"

    # Subsequent batch containing direction "02" MUST be blocked by PILOT_UNAPPROVED!
    res_next = gate_a.plan_batch_todo([{"direction_id": "02", "view_id": "v1", "completed": False}])
    assert res_next["ok"] is False
    assert res_next["code"] == BATCH_RENDER_GATE_CODES["PILOT_UNAPPROVED"]

    # Case B: record_outcome latches pilot_direction_id when initially None
    gate_b = create_pilot_spend_batch_gate({"initialApprovals": {"room-model": True}})
    gate_b.record_outcome({"direction_id": "dir-alpha", "view_id": "v1", "ok": True})
    assert gate_b.get_state()["pilot_direction_id"] == "dir-alpha"
    res_b = gate_b.plan_batch_todo([{"direction_id": "dir-beta", "view_id": "v1", "completed": False}])
    assert res_b["ok"] is False
    assert res_b["code"] == BATCH_RENDER_GATE_CODES["PILOT_UNAPPROVED"]


def test_finding3_thin_partition_slicing_desk_and_collinear_gap_bridge() -> None:
    # (a) 18mm (0.018m) partition peninsula at x in [1.591, 1.609], y in [0.0, 2.2]
    #     Desk at x=1.30..2.70, y=1.00..1.75 has all 4 corners, 4 midpoints (x=2.00), and center (2.00, 1.375)
    #     strictly inside the room polygon, while the 18mm partition slices clean through the desk!
    partition_room = compile_spatial_room_model(
        {
            "points": [
                [0.0, 0.0],
                [1.591, 0.0],
                [1.591, 2.2],
                [1.609, 2.2],
                [1.609, 0.0],
                [4.0, 0.0],
                [4.0, 4.0],
                [0.0, 4.0],
            ]
        }
    )
    sliced = audit_spatial_layout_containment(
        partition_room,
        [{"label": "SlicedDesk", "x": 1.30, "y": 1.00, "w": 1.40, "d": 0.75, "h": 0.75}],
    )
    assert sliced["valid"] is False
    assert any(d["code"] == "OUTSIDE_ROOM_POLYGON" and d["item"] == "SlicedDesk" for d in sliced["defects"])

    # (b) Off-center [2.1, 2.8] collinear gap cutout on north wall y=3.8:
    #     Thin ledger rail (x=0.2..3.8 -> midpoint x=2.0, y=3.795..3.805, d=0.01 <= 2*boundary_tol)
    #     has corners at x=0.2 & x=3.8 and midpoint at x=2.0 all within boundary_tol of y=3.8 walls,
    #     and y=3.805 never transversely intersects the recessed cutout walls, yet bridges [2.1, 2.8]!
    gap_room = compile_spatial_room_model(
        {
            "points": [
                [0.0, 0.0],
                [4.0, 0.0],
                [4.0, 3.8],
                [2.8, 3.8],
                [2.8, 3.2],
                [2.1, 3.2],
                [2.1, 3.8],
                [0.0, 3.8],
            ]
        }
    )
    gap_bridge = audit_spatial_layout_containment(
        gap_room,
        [{"label": "CollinearGapRail", "x": 0.2, "y": 3.795, "w": 3.6, "d": 0.01, "z": 1.5, "h": 0.05}],
    )
    assert gap_bridge["valid"] is False
    assert any(d["code"] == "OUTSIDE_ROOM_POLYGON" and d["item"] == "CollinearGapRail" for d in gap_bridge["defects"])


def test_finding4_and_5_rotated_obb_clipping_south_bookcase_tiebreak_and_rounding() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())

    # 1.0m x 1.0m table rotated 45 deg: bottom corner at (1.10, 0.09) grazes within wall_proximity_tol (0.12m)
    # of w1 just east of door D1 ([0.225, 1.075]). Unclipped projection would span x in [0.393, 1.807] and
    # falsely trigger OPENING_BLOCKED on D1; clipped near-wall slab spans [1.07, 1.13] (overlap 0.005m <= 0.02m)!
    half_side = 0.5
    cx, cy = 1.10, 0.09 + half_side * math.sqrt(2.0)
    rot_audit = audit_spatial_layout_containment(
        room,
        [
            {
                "label": "AngledCafeTable",
                "x": cx - half_side,
                "y": cy - half_side,
                "w": 1.0,
                "d": 1.0,
                "h": 0.75,
                "rotation_deg": 45.0,
            }
        ],
    )
    assert rot_audit["valid"] is True
    assert not any(d["code"] == "OPENING_BLOCKED" for d in rot_audit["defects"])
    assert len(rot_audit["wall_attributions"]) == 1
    assert rot_audit["wall_attributions"][0]["run"] == pytest.approx(0.06, abs=1e-4)

    # SouthBookcase: 1.8m wide bookcase 2cm off w1 (y=0.02) whose west end touches w8 at x=0.0 (0cm):
    # Must tie-break to w1 via (center_perp, -run) rather than w8!
    bookcase_audit = audit_spatial_layout_containment(
        room,
        [
            {
                "label": "SouthBookcase",
                "x": 0.0,
                "y": 0.02,
                "w": 1.80,
                "d": 0.35,
                "z": 0.1234567,
                "h": 2.1098768,
            }
        ],
        {"collision_tol": 0.02},
    )
    # Note: SouthBookcase overlaps D1 on w1, but its wall attribution must be w1 with 6-decimal rounding
    assert len(bookcase_audit["wall_attributions"]) == 1
    sb_attr = bookcase_audit["wall_attributions"][0]
    assert sb_attr["wall_id"] == "w1"
    assert sb_attr["interior_right_offset"] == round(sb_attr["interior_left_offset"] + sb_attr["run"], 6)
    assert sb_attr["z"] == 0.123457
    assert sb_attr["h"] == 2.109877


def test_finding6_height_and_z_validation() -> None:
    room = compile_spatial_room_model({"shape": "rectangle", "width": 4.0, "depth": 4.0})
    with pytest.raises(ValueError):
        audit_spatial_layout_containment(room, [{"label": "ZeroHeight", "x": 1.0, "y": 1.0, "w": 0.5, "d": 0.5, "h": 0.0}])
    with pytest.raises(ValueError):
        audit_spatial_layout_containment(room, [{"label": "NegHeight", "x": 1.0, "y": 1.0, "w": 0.5, "d": 0.5, "h": -0.2}])
    with pytest.raises(ValueError):
        audit_spatial_layout_containment(room, [{"label": "NegZ", "x": 1.0, "y": 1.0, "w": 0.5, "d": 0.5, "z": -1.0, "h": 0.5}])


def test_finding7_diagonal_camera_front_plane_clipping_and_tight_room_lte() -> None:
    room = compile_spatial_room_model(_sheffield_victorian_study_config())
    # Camera at (3.3, 0.8) looking NW toward (0.5, 3.5): closest point on East wall w2 is (3.6, 0.8) which lies
    # slightly BEHIND the camera plane, yet w2 extends North to (3.6, 3.8) well in front of the camera!
    diag = compile_spatial_camera_prompt(
        room,
        {"id": "v-diag", "from": [3.3, 0.8], "look_at": [0.5, 3.5], "camera": "28mm"},
    )
    assert "w2" not in diag["sides"]["BEHIND"]
    assert "w2" in diag["sides"]["RIGHT"]
    assert "W1" in diag["visible_window_tags"]

    # Boundary room with narrow_dim == 4.0 == tight_room_threshold must have is_tight_room is True (<= parity)
    exact_threshold_room = compile_spatial_room_model({"shape": "rectangle", "width": 4.0, "depth": 5.5})
    exact_cam = compile_spatial_camera_prompt(
        exact_threshold_room,
        {"id": "v-4m", "from": [2.0, 0.5], "look_at": [2.0, 5.0]},
    )
    assert exact_cam["is_tight_room"] is True


def test_finding8_bare_stem_drawings_and_empty_vector_arrays_in_dry_run() -> None:
    dry = validate_render_batch_dry_run(
        {
            "directions": [{"id": "01"}, {"id": "02"}, {"id": "03"}],
            "views": [
                {
                    "id": "v1",
                    "camera": "35mm",
                    "from": [1.0, 0.5],
                    "look_at": [1.0, 3.0],
                    "drawings": ["plan"],
                }
            ],
            "available_drawings": ["01-plan.png", "_shell-plan.png"],
            "room_confirmed": True,
            "backend": "paid-cloud",
            "paid_usd_per_image": 0.1234567,
        }
    )
    assert dry["valid"] is True
    assert dry["view_reports"][0]["resolved_refs"] == ["01-plan.png"]
    assert dry["view_reports"][0]["warnings"] == []
    # 02 & 03 fall back to _shell-plan.png
    assert dry["view_reports"][1]["resolved_refs"] == ["_shell-plan.png"]
    assert dry["view_reports"][1]["warnings"][0]["code"] == BATCH_RENDER_GATE_CODES["SHELL_DRAWING_FALLBACK"]
    assert dry["forecast"]["estimated_cost_usd"] == round(3 * 0.1234567, 6)

    # Empty sequence from=[] / look_at=() records MISSING_ORIENTATION_VECTORS without raising ValueError
    empty_vecs = validate_render_batch_dry_run(
        {
            "directions": [{"id": "01"}],
            "views": [{"id": "v-empty", "camera": "35mm", "from": [], "lookAt": ()}],
            "room_confirmed": True,
        }
    )
    assert empty_vecs["valid"] is False
    assert [e["code"] for e in empty_vecs["view_reports"][0]["errors"]] == [
        BATCH_RENDER_GATE_CODES["MISSING_ORIENTATION_VECTORS"]
    ]

    # Non-sequence or bool/NaN elements in from/look_at still raise ValueError
    for bad_vec in (123, "1,2", [True, 1.0], [float("nan"), 1.0], [1.0]):
        with pytest.raises(ValueError):
            validate_render_batch_dry_run(
                {
                    "directions": [{"id": "01"}],
                    "views": [{"id": "v-bad", "camera": "35mm", "from": bad_vec, "look_at": [1.0, 2.0]}],
                }
            )


def test_finding9_micro_gap_wall_snapping_and_default_feature_bounds() -> None:
    # Explicit walls with a 5e-5 micro-gap at y=2.0 on the East wall seam:
    # Without snapping, a horizontal ray at py=2.00002 leaks out through the seam!
    micro_gap_room = compile_spatial_room_model(
        {
            "walls": [
                {"id": "w1", "from": [0.0, 0.0], "to": [4.0, 0.0]},
                {"id": "w2a", "from": [4.0, 0.0], "to": [4.0, 2.0]},
                {"id": "w2b", "from": [4.0, 2.00005], "to": [4.0, 4.0]},
                {"id": "w3", "from": [4.0, 4.0], "to": [0.0, 4.0]},
                {"id": "w4", "from": [0.0, 4.0], "to": [0.0, 0.0]},
            ]
        }
    )
    by_id = {w["id"]: w for w in micro_gap_room["walls"]}
    assert by_id["w2a"]["p1"] == by_id["w2b"]["p0"]

    audit = audit_spatial_layout_containment(
        micro_gap_room,
        [{"label": "SeamAlignedTable", "x": 1.5, "y": 1.60002, "w": 0.8, "d": 0.8, "h": 0.75}],
    )
    assert audit["valid"] is True

    # Default feature width (min(0.2, wall_len)) validates [pos - width/2, pos + width/2] within wall bounds
    feat_ok = compile_spatial_room_model(
        {
            "shape": "rectangle",
            "width": 4.0,
            "depth": 4.0,
            "features": [{"tag": "S1", "kind": "socket", "wall": "w1", "pos": 0.5}],
        }
    )
    assert feat_ok["features"][0]["width"] == pytest.approx(0.2)

    with pytest.raises(ValueError):
        compile_spatial_room_model(
            {
                "shape": "rectangle",
                "width": 4.0,
                "depth": 4.0,
                "features": [{"tag": "S-bad", "kind": "socket", "wall": "w1", "pos": 0.02}],
            }
        )


def test_finding10_axes_dedup_and_pilot_gate_js_parity() -> None:
    # Deduplicating options["axes"] prevents duplicate axis inflation
    c1 = {"id": "a", "axes": {"plan": "Open studio north", "ceiling": "Exposed concrete"}}
    c2 = {"id": "b", "axes": {"plan": "Cellular partition south", "ceiling": "Exposed concrete"}}
    dedup_res = evaluate_structural_axes_diversity(
        [c1, c2],
        {"axes": ["plan", "plan", "plan", "ceiling"], "min_differing_axes": 2},
    )
    assert dedup_res["axes"] == ["plan", "ceiling"]
    assert dedup_res["valid"] is False
    assert dedup_res["pair_results"][0]["diff_count"] == 1

    with pytest.raises(ValueError):
        evaluate_structural_axes_diversity(
            [c1, c2],
            {"axes": ["plan", "plan"], "min_differing_axes": 2},
        )

    gate = create_pilot_spend_batch_gate(
        {
            "defaultBackend": "local",
            "fallbackBackend": "codex",
            "initialApprovals": {"pilot": True},
        }
    )
    assert gate.is_approved("__proto__") is False
    assert gate.is_approved("unknown") is False
    assert gate.is_approved(None) is False  # type: ignore[arg-type]
    assert gate.is_approved(True) is False  # type: ignore[arg-type]

    # resolve_fallback defaults current_backend to default_backend when None or ""
    assert gate.resolve_fallback() == {"ok": True, "backend": "codex", "code": None, "reason": None}
    assert gate.resolve_fallback("") == {"ok": True, "backend": "codex", "code": None, "reason": None}

    # revoke_gate accepts Mapping with reason: str
    rev = gate.revoke_gate("pilot", {"reason": "client requested revision"})
    assert rev == {"ok": True, "gate": "pilot", "approved": False, "reason": "client requested revision"}
    assert gate.is_approved("pilot") is False
    with pytest.raises(ValueError):
        gate.revoke_gate("pilot", {"reason": 123})  # type: ignore[dict-item]

    # Pass-2 zero-ceiling paid outcome halt when default_backend is free
    zero_gate = create_pilot_spend_batch_gate(
        {
            "defaultBackend": "local",
            "maxSpendUsd": 0,
            "initialApprovals": {"room-model": True, "pilot": True},
        }
    )
    zero_paid = zero_gate.record_outcome(
        {"directionId": "01", "viewId": "v1", "ok": True, "costUsd": 0, "backend": "openrouter"}
    )
    assert zero_paid["ok"] is False
    assert zero_paid["halted_code"] == BATCH_RENDER_GATE_CODES["SPEND_CEILING_EXCEEDED"]
