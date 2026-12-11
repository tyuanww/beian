from __future__ import annotations

import json
from pathlib import Path

import pymupdf
import pytest
from PIL import Image

from test_packaging_pipeline_v2 import pipeline_module
from test_packaging_structure_resolver import snap_lock_stroke_payload
from structure_v2 import resolve_structure_payload
from structure_v2.white_preview import bind_native_artwork


def source_and_artwork(tmp_path: Path, pipe):
    source = tmp_path / "source.ai"
    source.write_bytes(b"white preview source fixture")
    source_hash = pipe.file_sha256(source)
    payload = snap_lock_stroke_payload()
    payload["source"]["sha256"] = source_hash
    result = resolve_structure_payload(payload)
    assert result.white_preview_geometry
    artwork = tmp_path / "artwork.pdf"
    page_size = result.structure["source"]["page_size"]
    with pymupdf.open() as document:
        page = document.new_page(width=page_size[0] / pipe.PT_TO_MM, height=page_size[1] / pipe.PT_TO_MM)
        page.draw_rect(page.rect, color=(0, 0, 0), fill=(0.5, 0.3, 0.9))
        document.save(artwork)
    export = {"success": True, "source_ai": str(source), "print_pdf": str(artwork), "layers": ["刀线", "击凹", "印刷"]}
    return source, artwork, export, result


def test_white_preview_binds_native_ink_to_all_five_visible_faces(tmp_path):
    pipe = pipeline_module()
    source, artwork, export, result = source_and_artwork(tmp_path, pipe)
    source_hash, artwork_hash = pipe.file_sha256(source), pipe.file_sha256(artwork)
    args = (source, source_hash, artwork, artwork_hash, ["印刷"])
    bound, error = bind_native_artwork(result.white_preview_geometry, result.structure, export, *args)
    assert not error and bound
    assert len(bound["faces"]) == 4
    assert len(bound["choices"]) == 4
    for face, mapping in bound["choices"].items():
        assert set(mapping["faces"]) == {"front", "right", "back", "left", "top"}
        assert mapping["faces"]["front"]["artwork_layers"][0]["face_id"] == face

    fallback_export = {**export, "layers": ["刀线", "击凹", "彩稿"]}
    fallback, problem = bind_native_artwork(result.white_preview_geometry, result.structure, fallback_export, *args)
    assert not problem and fallback and fallback["print_layers"] == ["彩稿"]
    ambiguous, problem = bind_native_artwork(
        result.white_preview_geometry, result.structure,
        {**fallback_export, "layers": [*fallback_export["layers"], "产品稿"]}, *args,
    )
    assert not ambiguous and "多个可能来源" in problem
    partial, problem = bind_native_artwork(
        result.white_preview_geometry, result.structure, export, source, source_hash,
        artwork, artwork_hash, ["印刷", "条码"],
    )
    assert not partial and "印刷层" in problem

    worker_inputs = [
        (None, "Illustrator"),
        ({**export, "source_ai": "/another/source.ai"}, "Illustrator"),
        ({**export, "layers": ["刀线"]}, "印刷层"),
        ({**export, "layers": [*export["layers"], "烫银"]}, "烫银"),
    ]
    for evidence, reason in worker_inputs:
        candidate, problem = bind_native_artwork(result.white_preview_geometry, result.structure, evidence, *args)
        assert candidate is None
        assert reason in problem


def test_white_preview_rejects_stale_source_or_print_before_launch(tmp_path, monkeypatch):
    pipe = pipeline_module()
    source, artwork, export, result = source_and_artwork(tmp_path, pipe)
    bound, error = bind_native_artwork(
        result.white_preview_geometry, result.structure, export, source,
        pipe.file_sha256(source), artwork, pipe.file_sha256(artwork), ["印刷"],
    )
    assert not error and bound
    manifest = tmp_path / "structure_resolution.json"
    manifest.write_text(json.dumps({**result.as_dict(), "white_preview": bound}))
    def submit(attempt_id, *, cancelled=False, **changes):
        attempt = tmp_path / (".white-preview-" + attempt_id * 32)
        attempt.mkdir()
        request_path = attempt / "request.json"
        if cancelled:
            (attempt / "worker-claim.json").write_text('{"status":"cancelled"}')
        request = {
            "candidate_id": bound["id"], "front_face_id": bound["faces"][0]["id"],
            "source": str(source), "resolution": str(manifest), "artwork": str(artwork),
            "profile_id": "packshot-framing-v2",
        }
        request_path.write_text(json.dumps({**request, **changes}))
        return pipe.run_white_preview(request_path)

    monkeypatch.setattr(pipe, "_run_still_process", lambda *args: pytest.fail("started Blender with stale inputs"))
    with pytest.raises(pipe.PipelineError, match="白底候选或稿件已变化"):
        submit("a", candidate_id="a" * 64)
    with pytest.raises(pipe.PipelineError, match="当前白底候选中的正面"):
        submit("b", front_face_id="another-face")
    with pytest.raises(pipe.PipelineError, match="白底任务已被回收"):
        submit("c", cancelled=True)
    artwork.write_bytes(artwork.read_bytes() + b"changed")
    with pytest.raises(pipe.PipelineError, match="白底候选或稿件已变化"):
        submit("d")
    assert not list(tmp_path.glob(".white-preview-*/*.png"))


def legacy_preflight(tmp_path, *, layers=None, print_hash=False):
    pipe = pipeline_module()
    source, print_pdf, export, held = source_and_artwork(tmp_path, pipe)
    project = tmp_path / "f1a2b3c4"
    native = project / "illustrator_semantic"
    native.mkdir(parents=True)
    artwork = print_pdf.rename(native / "artwork.pdf")
    full = native / "full.pdf"
    full.write_bytes(artwork.read_bytes())
    sidecar = native / "structure.json"
    pipe.save_json(sidecar, held.structure)
    receipt = native / "illustrator_result.json"
    receipt_paths = {
        "source_ai": str(source), "print_pdf": str(artwork), "structure_json": str(sidecar), "full_pdf": str(full),
    }
    attempt_id = "0" * 32
    source_hash = pipe.file_sha256(source)
    pipe.save_json(native / "illustrator_input.json", {
        **receipt_paths, "attempt_id": attempt_id, "source_sha256": source_hash,
        "result_json": str(receipt), "print_layers": ["印刷"],
    })
    pipe.save_json(receipt, {
        **export, **receipt_paths, "attempt_id": attempt_id, "layers": layers or export["layers"],
    })
    preview = pipe.render_pdf_thumbnail(artwork, project / "structure_preview", width_px=5_600)
    previous = held.as_dict()
    if print_hash:
        previous["deboss_plate"] = {"source_sha256": source_hash, "artwork_sha256": pipe.file_sha256(artwork)}
    resolution = project / "structure_resolution.json"
    pipe.save_json(resolution, previous)
    template = tmp_path / "template.json"
    pipe.save_json(template, {"print_layers": ["印刷"]})
    product = {
        "code": project.name, "slug": "pack", "display_name": "旧稿测试",
        "source_ai": source.name, "template": template.name, "structure_engine": "v2",
    }
    return pipe, product, resolution, native, preview


@pytest.mark.parametrize(("print_hash", "foil"), [(False, False), (True, False), (False, True)])
def test_legacy_white_preview_reuses_bound_native_export(tmp_path, monkeypatch, print_hash, foil):
    layers = ["刀线", "标注", "击凹", "烫银", "印刷"] if foil else None
    pipe, product, resolution, native, preview = legacy_preflight(tmp_path, layers=layers, print_hash=print_hash)
    if not print_hash:
        original_bytes = preview.read_bytes()
        with Image.open(preview) as image:
            rgba = image.convert("RGBA")
        rgba.save(preview)
        assert preview.read_bytes() != original_bytes
    else:
        monkeypatch.setattr(pipe, "render_pdf_thumbnail", lambda *args, **kwargs: pytest.fail("print hash already proven"))
    before = {file: file.read_bytes() for file in [*native.iterdir(), preview]}
    monkeypatch.setattr(pipe, "run_illustrator_structure_export", lambda *args, **kwargs: pytest.fail("reopened Illustrator"))
    with pytest.raises(pipe.PipelineHold) as raised:
        pipe.preflight_product(product, tmp_path, tmp_path, False, {}, False, reuse_legacy_white_preview=True)
    assert raised.value.code == "structure_snap_lock_fold_order_required"
    assert raised.value.status == "unsupported"
    assert raised.value.details["artwork_preview"] == str(preview)
    assert raised.value.details["structure_sidecar"] == str(native / "structure.json")
    assert before == {file: file.read_bytes() for file in before}
    published = pipe.load_json(resolution)
    assert published["status"] == "unsupported"
    assert published["white_preview_checked"] is True
    assert "resolved" not in published
    if foil:
        assert "white_preview" not in published
        assert "烫银" in published["white_preview_problem"]
    else:
        assert published["white_preview"]["artwork_sha256"] == pipe.file_sha256(native / "artwork.pdf")
        assert len(published["white_preview"]["faces"]) == 4


@pytest.mark.parametrize("inconsistency", ["attempt", "source", "preview", "print", "hash", "geometry", "location", "no_check"])
def test_legacy_white_preview_reverts_to_ordinary_preflight_on_missing_or_stale_proof(
    tmp_path, monkeypatch, inconsistency,
):
    pipe, product, resolution, native, preview = legacy_preflight(tmp_path, print_hash=inconsistency == "hash")
    artwork = native / "artwork.pdf"
    if inconsistency == "attempt":
        result = native / "illustrator_result.json"
        pipe.save_json(result, {**pipe.load_json(result), "attempt_id": "1" * 32})
    elif inconsistency == "source":
        (tmp_path / product["source_ai"]).write_bytes(b"another source")
    elif inconsistency == "preview":
        preview.unlink()
    elif inconsistency == "print":
        with pymupdf.open(artwork) as document:
            document[0].draw_circle((40, 40), 20, fill=(1, 1, 0))
            document.saveIncr()
    elif inconsistency == "hash":
        with artwork.open("ab") as stream:
            stream.write(b"\n% change PDF bytes without changing its visible content")
    elif inconsistency == "geometry":
        old = pipe.load_json(resolution)
        changed = snap_lock_stroke_payload(mirrored=True)
        changed["source"]["sha256"] = old["structure"]["source"]["sha256"]
        assert resolve_structure_payload(changed).code == old["code"]
        pipe.save_json(native / "structure.json", changed)
    elif inconsistency == "location":
        destination = artwork.rename(tmp_path / "copied.pdf")
        artwork.symlink_to(destination)
    before = resolution.read_bytes()

    def native_preflight(*args, **kwargs):
        assert args[0] == tmp_path / product["source_ai"]
        raise pipe.PipelineError("ordinary preflight")

    monkeypatch.setattr(pipe, "run_illustrator_structure_export", native_preflight)
    with pytest.raises(pipe.PipelineError, match="ordinary preflight"):
        pipe.preflight_product(
            product, tmp_path, tmp_path, False, {}, False, reuse_legacy_white_preview=inconsistency != "no_check",
        )
    assert resolution.read_bytes() == before
