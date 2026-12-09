from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import subprocess

from PIL import Image
import pymupdf
import pytest

PACKAGING = Path(__file__).resolve().parents[4] / "workers" / "packaging"
if str(PACKAGING) not in sys.path:
    sys.path.insert(0, str(PACKAGING))

from packaging_structure_fixture import semantic_box  # noqa: E402
import pipeline  # noqa: E402
from structure_v2 import confirm_structure, resolve_structure_payload  # noqa: E402
from structure_v2.factory_layers import flat_pouch_hint  # noqa: E402
from structure_v2.pouch import POUCH_NET_PROPOSAL_SCHEMA, POUCH_UNSUPPORTED_MESSAGE  # noqa: E402


def two_panel_payload(
    *,
    source_hash: str = "a" * 64,
    left: tuple[float, float, float, float] = (0.0, 0.0, 80.0, 120.0),
    right: tuple[float, float, float, float] = (100.0, 0.0, 180.0, 120.0),
    extra: tuple[float, float, float, float] | None = None,
    single: bool = False,
    notched: bool = False,
) -> dict:
    rectangles = [left] if single else [left, right] + ([extra] if extra else [])
    segment_faces: dict[tuple[tuple[float, float], tuple[float, float]], list[int]] = {}
    for index, (x0, y0, x1, y1) in enumerate(rectangles):
        corners = ((x0, y0), (x1, y0), (x1, y1), (x0, y1))
        if notched:
            corners += ((x0, y0 + 30), (x0 + 3, y0 + 26), (x0, y0 + 22))
        for start, end in zip(corners, corners[1:] + corners[:1]):
            segment_faces.setdefault(tuple(sorted((start, end))), []).append(index)
    points = sorted({point for segment in segment_faces for point in segment})
    vertex_ids = {point: f"v-{index}" for index, point in enumerate(points, start=1)}
    return {
        "schema": "packaging-structure/1",
        "units": "mm",
        "source": {
            "sha256": source_hash,
            "adapter": "illustrator-stroke-proposal/1",
            "adapter_version": "1.0.0",
            "coordinate_space": "artboard-top-left",
            "page_size": [220.0, 140.0],
        },
        "vertices": [
            {"id": vertex_ids[point], "x": point[0], "y": point[1]}
            for point in points
        ],
        "edges": [
            {
                "id": f"e-{index}",
                "start": vertex_ids[start],
                "end": vertex_ids[end],
                "assignment": "cut",
                "source_refs": [f"pouch:{index}"],
            }
            for index, ((start, end), _names) in enumerate(sorted(segment_faces.items()), start=1)
        ],
        "faces": [],
        "folds": [],
        "root_face": None,
        "validation": {
            "status": "review_required",
            "errors": ["structure_proposal_requires_confirmation"],
            "warnings": [],
        },
    }


def test_two_similar_panels_with_pouch_hint_ask_for_front():
    result = resolve_structure_payload(two_panel_payload(), pouch_hint=True)
    assert result.status == "review_required"
    assert result.code == "structure_face_mapping_incomplete"
    assert result.message and "膜袋" in result.message
    nets = (result.topology or {}).get("net_proposals") or []
    assert len(nets) == 1
    assert nets[0]["schema"] == POUCH_NET_PROPOSAL_SCHEMA
    assert len(nets[0]["body_face_ids"]) == 2
    assert len(nets[0]["valid_anchors"]) == 2


def test_two_similar_panels_without_pouch_hint_stay_carton_fail():
    result = resolve_structure_payload(two_panel_payload(), pouch_hint=False)
    assert result.status == "review_required"
    assert result.code == "structure_box_net_missing"
    assert result.message and "膜袋" not in result.message


def test_mianmo_name_does_not_divert_without_pouch_marker():
    result = resolve_structure_payload(two_panel_payload(), pouch_hint=False)
    assert result.code == "structure_box_net_missing"


def test_three_panels_with_pouch_hint_are_unsupported_pouch():
    result = resolve_structure_payload(
        two_panel_payload(extra=(200.0, 0.0, 280.0, 120.0)),
        pouch_hint=True,
    )
    assert result.status == "unsupported"
    assert result.code == "structure_category_unsupported"
    assert result.message == POUCH_UNSUPPORTED_MESSAGE


def test_dissimilar_panels_with_pouch_hint_are_unsupported_pouch():
    result = resolve_structure_payload(
        two_panel_payload(right=(100.0, 0.0, 130.0, 40.0)),
        pouch_hint=True,
    )
    assert result.status == "unsupported"
    assert result.code == "structure_category_unsupported"


def test_carton_with_pouch_hint_still_folds_as_carton():
    payload = semantic_box()
    payload["source"]["adapter"] = "illustrator-stroke-proposal/1"
    payload["faces"] = []
    payload["folds"] = []
    payload["root_face"] = None
    payload["validation"] = {
        "status": "review_required",
        "errors": ["structure_proposal_requires_confirmation"],
        "warnings": [],
    }
    result = resolve_structure_payload(payload, pouch_hint=True)
    assert result.status == "review_required"
    nets = (result.topology or {}).get("net_proposals") or []
    assert nets
    assert nets[0]["schema"] == "box-net-proposal/3"


def test_confirm_pouch_writes_paper_only_sides(tmp_path: Path):
    source = tmp_path / "26H11A-膜袋.ai"
    source.write_bytes(b"pouch-v1-source")
    payload = two_panel_payload(source_hash=hashlib.sha256(source.read_bytes()).hexdigest())
    proposed = resolve_structure_payload(payload, pouch_hint=True)
    assert proposed.status == "review_required"
    net = proposed.topology["net_proposals"][0]
    front_id = net["valid_anchors"][0]["front_face_id"]
    turns = net["valid_anchors"][0]["preferred_quarter_turns"]
    resolution = tmp_path / "structure_resolution.json"
    resolution.write_text(
        json.dumps(
            {
                "status": "review_required",
                "structure": proposed.structure,
                "topology": proposed.topology,
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    sidecar = tmp_path / "approved.json"
    result = confirm_structure(
        source=source,
        resolution_path=resolution,
        decisions={"anchor": {"proposal_id": net["id"], "front_face_id": front_id, "quarter_turns": turns}},
        output_path=sidecar,
    )
    assert result["ok"] is True
    approved = json.loads(sidecar.read_text(encoding="utf-8"))
    assert approved["packaging_family"] == "pouch"
    roles = {face["role"] for face in approved["faces"]}
    assert roles == {"front", "back"}
    ready = resolve_structure_payload(approved)
    assert ready.status == "ready"
    assert ready.resolved is not None
    assert ready.resolved["packaging_family"] == "pouch"
    assert ready.resolved["dimensions_mm"]["depth"] == 3.0
    assert ready.resolved["faces"]["left"]["paper_only"] is True
    assert ready.resolved["faces"]["right"]["artwork_layers"] == []
    assert ready.resolved["faces"]["front"]["artwork_layers"]
    assert ready.resolved["faces"]["back"]["artwork_layers"]


@pytest.mark.parametrize(
    ("title", "source_filename", "single", "preflight", "count"),
    [
        ("转曲D 达肤妍祛痘细肤面膜30ml稿件 26H11A", None, False, True, 2),
        ("26H11A-单片面膜", None, True, False, 1),
        ("26H11A", "26H11A-单片面膜.ai", True, False, 1),
    ],
)
def test_flat_pouch_produces_print_only_without_blender(tmp_path, title, source_filename, single, preflight, count):
    artwork = tmp_path / "artwork.pdf"
    with pymupdf.open() as document:
        unit = 72 / 25.4
        page = document.new_page(width=220 * unit, height=140 * unit)
        page.draw_rect(pymupdf.Rect(0, 0, 220 * unit, 140 * unit), fill=(1, 0, 0))
        page.draw_rect(pymupdf.Rect(95 * unit, 0, 220 * unit, 140 * unit), fill=(0, 0, 1))
        if count == 2:
            page.set_rotation(90)
        document.save(artwork)
    source = tmp_path / "upload.ai"
    source.write_bytes(artwork.read_bytes())
    sidecar = tmp_path / "source-structure.json"
    sidecar.write_text(json.dumps(two_panel_payload(
        source_hash=hashlib.sha256(source.read_bytes()).hexdigest(),
        single=single,
        notched=True,
    )))
    template = tmp_path / "template.json"
    template.write_text("{}")
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({
        "output_root": "out",
        "blender_executable": "unavailable-blender.exe",
        "illustrator": {"enabled": False},
        "products": [{
            "code": "local",
            "slug": "pack",
            "display_name": title,
            "source_ai": source.name,
            **({"source_filename": source_filename} if source_filename else {}),
            "structure_sidecar": sidecar.name,
            "artwork_pdf": artwork.name,
            "template": template.name,
            "structure_engine": "v2",
        }],
    }))
    command = [sys.executable, str(PACKAGING / "pipeline.py"), str(manifest)]
    if preflight:
        command.append("--preflight-only")
    completed = subprocess.run(command, capture_output=True, text=True, check=False)
    assert completed.returncode == 0, completed.stderr
    report = json.loads(completed.stdout)
    job, = report["products"]
    assert job["flat_pouch_faces"] == count
    assert job["outputs"] == {}
    assert len(json.loads(Path(job["structure_resolution_path"]).read_text())["flat_pouch"]) == count
    assert job["structure_source_sha256"] == hashlib.sha256(source.read_bytes()).hexdigest()
    if count == 2:
        with Image.open(job["structure_artwork_preview_path"]) as preview:
            assert preview.format == "PNG" and preview.width > preview.height
    else:
        assert "structure_artwork_preview_path" not in job
    assert "STAGE blender" not in completed.stderr
    assets = tmp_path / "out" / "local" / "assets"
    assert sorted(path.name for path in assets.iterdir()) == (
        ["panel_back.png", "panel_front.png"] if count == 2 else ["panel_front.png"]
    )
    with Image.open(assets / "panel_front.png") as front:
        assert front.getpixel((100, 450)) == (255, 0, 0, 255)
        assert front.getpixel((12, round(26 * 300 / 25.4)))[3] == 0
    if count == 2:
        with Image.open(assets / "panel_back.png") as back:
            assert back.getpixel((100, 450)) == (0, 0, 255, 255)


def test_flat_pouch_can_add_a_layer_after_an_incomplete_preflight(tmp_path, monkeypatch):
    artwork = tmp_path / "artwork.pdf"
    with pymupdf.open() as document:
        unit = 72 / 25.4
        page = document.new_page(width=220 * unit, height=140 * unit)
        page.draw_rect(page.rect, fill=(1, 0, 0))
        document.save(artwork)
    source = tmp_path / "upload.ai"
    source.write_bytes(artwork.read_bytes())
    source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    (tmp_path / "template.json").write_text("{}")
    sidecar = tmp_path / "structure.json"
    candidates = [
        {"name": "刀线", "stroke_only_path_count": 6},
        {"name": "撕口线", "stroke_only_path_count": 1},
    ]

    def export_structure(*_args, proposal_layers, **_kwargs):
        payload = two_panel_payload(source_hash=source_hash, single=True, notched=True)
        if "撕口线" not in proposal_layers:
            payload["edges"].pop()
        sidecar.write_text(json.dumps(payload))
        return {
            "print_pdf": str(artwork),
            "structure_json": str(sidecar),
            "layers": ["刀线", "撕口线", "印刷"],
            "proposal_layer_candidates": candidates,
        }

    monkeypatch.setattr(pipeline, "run_illustrator_structure_export", export_structure)
    product = {
        "code": "local", "slug": "pack", "display_name": "26H11A", "source_ai": source.name,
        "source_filename": "26H11A-单片面膜.ai", "template": "template.json", "structure_engine": "v2",
    }
    output = tmp_path / "out"
    with pytest.raises(pipeline.PipelineHold) as hold:
        pipeline.preflight_product_v2(product, tmp_path, output, False, {"enabled": True})
    assert hold.value.status == "review_required"
    assert hold.value.code == "structure_flat_pouch_outline_unverified"
    resolution = json.loads(hold.value.resolution_path.read_text())
    assert resolution["status"] == "review_required"
    assert [row["name"] for row in resolution["input_candidates"]["proposal_layers"]] == ["刀线", "撕口线"]

    selected = {**product, "proposal_layers": ["刀线", "撕口线"], "proposal_source_sha256": source_hash}
    resolved = pipeline.preflight_product_v2(selected, tmp_path, output, False, {"enabled": True})
    assert resolved["flat_pouch_faces"] == 1
    assert Path(resolved["assets"]["front"]).is_file()

    candidates.clear()
    with pytest.raises(pipeline.PipelineHold) as no_candidates:
        pipeline.preflight_product_v2(product, tmp_path, output, False, {"enabled": True})
    assert no_candidates.value.status == "unsupported"


def test_flat_pouch_hint_requires_both_packaging_evidence_and_closed_knife_paths():
    generic_mask = flat_pouch_hint(Path("26H11A-面膜.ai"), ["印刷", "刀线"], {})
    assert generic_mask == "pair"
    assert flat_pouch_hint(Path("面膜盒装.ai"), ["膜袋"], {}) is None
    assert flat_pouch_hint(Path("7袋装花盒.ai"), [], {}) is None
    assert flat_pouch_hint(Path("其它稿.ai"), ["印刷", "刀线"], {}) is None
    assert not resolve_structure_payload(two_panel_payload(single=True), flat_hint=generic_mask).flat_pouch
    assert not resolve_structure_payload(
        two_panel_payload(extra=(200, 0, 280, 120)), flat_hint=generic_mask,
    ).flat_pouch
    not_closed = two_panel_payload()
    not_closed["edges"].pop()
    assert not resolve_structure_payload(not_closed, flat_hint=generic_mask).flat_pouch


def test_verified_carton_still_wins_with_mask_title():
    payload = semantic_box()
    ready = resolve_structure_payload(payload, flat_hint="pair")
    assert ready.status == "ready"
    assert ready.resolved is not None and not ready.flat_pouch
    assert set(ready.resolved["faces"]) == {"front", "back", "left", "right", "top", "bottom"}
