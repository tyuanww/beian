#!/usr/bin/env python3
from __future__ import annotations

import argparse
import concurrent.futures
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
import hashlib
import json
import math
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from typing import Any, Mapping

from PIL import Image

try:
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import ArrayObject, NameObject
except ImportError:
    if __name__ == "__main__":
        print(json.dumps({"ok": False, "error": "缺少 pypdf"}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(2)
    raise


PIPELINE_VERSION = "1.5.1"
MAX_RASTER_PIXELS = 32_000_000
MAX_EXPLICIT_PROPOSAL_LAYERS = 16
MAX_PROPOSAL_LAYER_CANDIDATES = 128
MAX_PROPOSAL_PREVIEW_PATHS = 5_000
MAX_PROPOSAL_PREVIEW_POINTS = 20_000
MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER = 512
MAX_PROPOSAL_PREVIEW_POINTS_PER_PATH = 256
STRUCTURE_INPUT_CANDIDATES_SCHEMA = "packaging-structure-input-candidates/2"
STRUCTURE_INPUT_PREVIEW_SCHEMA = "illustrator-layer-preview/1"
STRUCTURE_SOURCE_RESCAN_FIELD = "structure_source_rescan_sha256"
ILLUSTRATOR_TIMEOUT_SECONDS = 1260
ROOT = Path(__file__).resolve().parent
BLENDER_SCRIPT = ROOT / "blender" / "render_job.py"
CAMERA_FRAME = ROOT / "camera_frame.py"
PPT_SCRIPT = ROOT / "ppt" / "build_product_ppt.mjs"
ILLUSTRATOR_WORKER = ROOT / "illustrator" / "illustrator_worker.py"
ILLUSTRATOR_JSX = ROOT / "illustrator" / "export_ai.jsx"
ILLUSTRATOR_STRUCTURE_JSX = ROOT / "illustrator" / "export_structure.jsx"
ILLUSTRATOR_CURVE_HELPER = ROOT / "illustrator" / "curve_flatten.js"
ILLUSTRATOR_UNATTENDED_HOST = ROOT / "illustrator" / "unattended_host.jsx"
ILLUSTRATOR_RUNNER = ROOT / "illustrator" / "run_export.applescript"
ILLUSTRATOR_WINDOWS_RUNNER = ROOT / "illustrator" / "run_export.vbs"
ILLUSTRATOR_AGENT_CLIENT = ROOT / "illustrator" / "illustrator_agent.py"
ILLUSTRATOR_AGENT_SERVER = ROOT.parents[1] / "scripts" / "windows" / "illustrator-agent.ps1"
DIELINE_SCRIPT = ROOT / "dieline.py"
RENDER_CONTRACT_SCRIPT = ROOT / "render_contract.py"
STRUCTURE_V2_FILES = tuple(sorted((ROOT / "structure_v2").glob("*.py")))
SOURCE_RECOVERY_CODES = ROOT / "structure_v2" / "source_recovery_codes.json"

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from dieline import PT_TO_MM, layout_to_template, parse_knife_pdf, pick_knife_layer  # noqa: E402
from structure_v2 import (  # noqa: E402
    ArtworkMappingError,
    ResolutionResult,
    factory_input_hold,
    load_structure,
    print_layer_failure_message,
    render_face_assets,
    resolve_structure,
    stroke_proposal_clears_face_interiors,
)
from structure_v2.artwork import render_flat_pouch_faces, render_white_preview_faces, validate_proposal_artwork  # noqa: E402
from structure_v2.factory_layers import flat_pouch_hint, is_print_or_process_plate_layer_name  # noqa: E402
from structure_v2.flat_pouch import FLAT_POUCH_OUTLINE_UNVERIFIED  # noqa: E402
from structure_v2.deboss import DebossTextures, render_deboss_textures, supports_deboss  # noqa: E402
from structure_v2.snap_lock import SnapLockClosure  # noqa: E402
from structure_v2.white_preview import SCHEMA as WHITE_PREVIEW_SCHEMA, bind_native_artwork, candidate_id as white_preview_candidate_id  # noqa: E402
from render_contract import (  # noqa: E402
    RenderContractError,
    apply_blender_result,
    bind_persisted_job_to_project,
    blender_execution_plan,
    persistable_plan_from_bound_job,
    render_plan_for_new_job_and_persisted_result,
    render_plan_for_resolved_job,
    v1_diagnostic_render,
    validate_job_asset_contract,
    validate_job_output_contract,
    white_preview_render_plan,
)
from white_background import png_bytes_over_white  # noqa: E402
from blender_process import BlenderProcessError, run_bounded_blender  # noqa: E402

DEFAULT_NODE_MODULES = Path(os.environ.get("RUNTIME_NODE_MODULES", ""))
DEFAULT_RUNTIME_BIN = Path(os.environ.get("RUNTIME_BIN_DIR", ""))
DEFAULT_PRESENTATION_SKILL = Path(os.environ.get("PRESENTATION_SKILL_DIR", ""))
WINDOWS_NODE_CANDIDATES = (
    Path(r"C:\Program Files\nodejs\node.exe"),
    Path(r"C:\Program Files (x86)\nodejs\node.exe"),
    Path.home() / "AppData" / "Local" / "Programs" / "nodejs" / "node.exe",
)
DEFAULT_ILLUSTRATOR_APP = Path(
    "/Applications/Adobe Illustrator 2026/Adobe Illustrator.app"
)


class PipelineError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        code: str = "packaging_failed",
        cause: str | None = None,
        fix: str | None = None,
    ):
        public_message = str(message).strip() or "打样中断"
        super().__init__(public_message)
        self.message = public_message
        self.code = str(code).strip() or "packaging_failed"
        self.cause = str(cause or "").strip()
        self.fix = str(fix or "").strip()

    def as_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": False,
            "code": self.code,
            "error": self.message[:80],
        }
        if self.cause:
            payload["cause"] = self.cause[:240]
        if self.fix:
            payload["fix"] = self.fix[:160]
        return payload


class PipelineHold(PipelineError):
    """A recoverable V2 product state, not a worker crash."""

    def __init__(
        self,
        *,
        status: str,
        code: str,
        message: str,
        resolution_path: Path,
        details: dict[str, Any] | None = None,
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.resolution_path = resolution_path
        self.details = dict(details or {})

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": False,
            "kind": "structure_resolution",
            "structure_status": self.status,
            "code": self.code,
            "message": self.message,
            "resolution_path": str(self.resolution_path),
            "details": self.details,
        }


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as stream:
        return json.load(stream)


def save_json(path: Path, value: Any) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(
        prefix=path.name + ".", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temp_name, path)
    except Exception:
        try:
            Path(temp_name).unlink()
        except FileNotFoundError:
            pass
        raise


class StructureRecognitionAttempt:
    def __init__(self, output_root: Path, project_dir: Path, source_sha256: str):
        self.id = uuid.uuid4().hex
        self.path = project_dir / "structure_attempts" / f"{self.id}.json"
        self.task_ref = (
            hashlib.sha256(output_root.name.encode("ascii")).hexdigest()[:16]
            if output_root.parent.name == "mockups" and re.fullmatch(r"[0-9a-f]{12}", output_root.name)
            else None
        )
        self.source_ref = hashlib.sha256(source_sha256.encode("ascii")).hexdigest()[:16]
        self.started_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        self.started = time.perf_counter()
        self.export_elapsed_ms: int | None = None
        self.mixed_dieline: dict[str, str] | None = None

    def record(self, stage: str, outcome: str, *, code: str | None = None, **counts: int) -> None:
        elapsed_ms = round((time.perf_counter() - self.started) * 1000)
        if self.export_elapsed_ms is None and (stage == "structure_resolution" or outcome == "failed"):
            self.export_elapsed_ms = elapsed_ms
        event = {
            "kind": "mockup_structure_attempt",
            "attempt_id": self.id,
            "task_ref": self.task_ref,
            "source_ref": self.source_ref,
            "started_at": self.started_at,
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "elapsed_ms": elapsed_ms,
            "export_elapsed_ms": self.export_elapsed_ms,
            "stage": stage,
            "outcome": outcome,
            "code": code,
            **counts,
        }
        if self.mixed_dieline is not None:
            event["mixed_dieline"] = self.mixed_dieline
        try:
            save_json(self.path, event)
        except OSError:
            print(json.dumps(event, separators=(",", ":")), file=sys.stderr, flush=True)

    def record_resolution(self, resolution: ResolutionResult) -> None:
        topology = resolution.topology or {}
        proposals = topology.get("net_proposals", [])
        self.record(
            "structure_resolution",
            "recognized" if resolution.status == "ready" or proposals else "unresolved",
            code=resolution.code,
            edges=len((resolution.structure or {}).get("edges", [])),
            net_proposals=len(proposals),
            front_anchors=sum(len(proposal.get("valid_anchors", [])) for proposal in proposals),
        )


def explicit_proposal_layers(
    value: Any,
    selected_source_sha256: Any,
    current_source_sha256: str,
) -> list[str]:
    selected_hash = str(selected_source_sha256 or "").strip().lower()
    if (
        len(selected_hash) != 64
        or any(character not in "0123456789abcdef" for character in selected_hash)
        or selected_hash != current_source_sha256
    ):
        raise PipelineError(
            "稿件已变化，请重新选择结构层",
            code="packaging_structure_selection_stale",
            cause="proposal layer selection is not bound to the current source SHA-256",
            fix="重新识别当前稿件，再从这次返回的候选层中选择",
        )
    if (
        not isinstance(value, list)
        or not value
        or len(value) > MAX_EXPLICIT_PROPOSAL_LAYERS
        or any(not isinstance(item, str) or not item.strip() for item in value)
    ):
        raise PipelineError(
            "结构层选择无效，请重新选择",
            code="packaging_structure_selection_invalid",
            cause="proposal_layers must contain 1 to 16 non-empty layer names",
            fix="从当前稿件列出的候选层中重新选择，不要手填或沿用旧稿选择",
        )
    normalized: list[str] = []
    for item in value:
        if len(item) > 160:
            raise PipelineError(
                "结构层选择无效，请重新选择",
                code="packaging_structure_selection_invalid",
                cause="proposal layer name exceeds 160 characters",
                fix="从当前稿件列出的候选层中重新选择，不要手填或沿用旧稿选择",
            )
        # Illustrator selects layers by exact name. Whitespace is part of that
        # identity; strip is only an emptiness check at the manifest boundary.
        if not is_print_or_process_plate_layer_name(item) and item not in normalized:
            normalized.append(item)
    return normalized


def _source_rescan_requested(product: Mapping[str, Any], source_sha256: str) -> bool:
    if STRUCTURE_SOURCE_RESCAN_FIELD not in product:
        return False
    if product[STRUCTURE_SOURCE_RESCAN_FIELD] != source_sha256:
        raise PipelineError(
            "稿件已变化，请重新识别结构",
            code="packaging_structure_selection_stale",
            cause="source rescan is not bound to the current source SHA-256",
            fix="从当前任务详情重新发起原稿识别",
        )
    if any(key in product for key in ("proposal_layers", "structure_sidecar", "artwork_pdf")):
        raise PipelineError(
            "原稿识别与已选结构冲突，请重新识别",
            code="packaging_structure_selection_invalid",
            cause="source rescan cannot include selected layers or derived artifacts",
            fix="从当前任务详情重新发起原稿识别",
        )
    return True


def structure_input_candidates(
    illustrator_result: dict[str, Any] | None,
    source_sha256: str,
    *,
    allow_plate_only: bool = False,
) -> dict[str, Any] | None:
    raw_candidates = (
        illustrator_result.get("proposal_layer_candidates")
        if isinstance(illustrator_result, dict)
        else None
    )
    if not isinstance(raw_candidates, list):
        return None
    validated: list[tuple[str, str, int, dict[str, Any]]] = []
    legacy_plate_rows: list[dict[str, Any]] = []
    display_counts: dict[str, int] = {}
    for raw in raw_candidates[:MAX_PROPOSAL_LAYER_CANDIDATES]:
        if not isinstance(raw, dict):
            continue
        raw_name = raw.get("name")
        if not isinstance(raw_name, str):
            continue
        display_name = raw_name.strip()
        count = raw.get("stroke_only_path_count")
        if (
            not display_name
            or len(raw_name) > 160
            or raw.get("ambiguous_name", False) is not False
            or not isinstance(count, int)
            or isinstance(count, bool)
            or count < 1
        ):
            continue
        if is_print_or_process_plate_layer_name(display_name):
            legacy_plate_rows.append(raw)
            continue
        validated.append((raw_name, display_name, min(count, 1_000_000), raw))
        display_counts[display_name] = display_counts.get(display_name, 0) + 1

    proposal_layers: list[dict[str, Any]] = []
    preview_layers: list[dict[str, Any]] = []
    preview_path_count = 0
    preview_point_count = 0
    raw_page_size = illustrator_result.get("page_size_points")
    page_size_points = (
        [float(raw_page_size[0]), float(raw_page_size[1])]
        if isinstance(raw_page_size, list)
        and len(raw_page_size) == 2
        and all(
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(float(value))
            and 1 <= float(value) <= 1_000_000
            for value in raw_page_size
        )
        else None
    )
    for name, display_name, count, raw in validated:
        # Two physically different layers can have identical or whitespace-
        # equivalent names. A name-only selector cannot distinguish them, so
        # omit the whole ambiguous group instead of selecting multiple layers.
        if display_counts[display_name] != 1:
            continue
        candidate_hash = hashlib.sha256(
            (source_sha256 + "\0" + name).encode("utf-8")
        ).hexdigest()[:16]
        candidate_id = f"proposal-layer-{candidate_hash}"
        proposal_layers.append(
            {"id": candidate_id, "name": name, "stroke_only_path_count": count}
        )
        consumed = _consume_preview_paths(
            raw,
            candidate_id,
            page_size_points,
            preview_layers,
            preview_path_count,
            preview_point_count,
        )
        preview_path_count, preview_point_count = consumed
    preview_plates: list[dict[str, Any]] = []
    plate_preview_path_count = 0
    plate_preview_point_count = 0
    raw_plates = illustrator_result.get("preview_plate_candidates")
    if not isinstance(raw_plates, list):
        raw_plates = []
    known_plates = {row.get("name") for row in raw_plates if isinstance(row, dict) and isinstance(row.get("name"), str)}
    raw_plates = [*raw_plates, *(row for row in legacy_plate_rows if row["name"] not in known_plates)]
    if raw_plates:
        plate_names: dict[str, int] = {}
        plate_rows: list[tuple[str, str, dict[str, Any]]] = []
        for raw in raw_plates[:MAX_PROPOSAL_LAYER_CANDIDATES]:
            if not isinstance(raw, dict):
                continue
            raw_name = raw.get("name")
            if not isinstance(raw_name, str):
                continue
            display_name = raw_name.strip()
            if (
                not display_name
                or len(raw_name) > 160
                or raw.get("ambiguous_name", False) is not False
            ):
                continue
            plate_rows.append((raw_name, display_name, raw))
            plate_names[display_name] = plate_names.get(display_name, 0) + 1
        proposal_names = {layer["name"].strip() for layer in proposal_layers}
        for name, display_name, raw in plate_rows:
            if plate_names[display_name] != 1 or display_name in proposal_names:
                continue
            plate_id = "preview-plate-" + hashlib.sha256(
                (source_sha256 + "\0" + name).encode("utf-8")
            ).hexdigest()[:16]
            preview_plates.append({"id": plate_id, "name": name})
            consumed = _consume_preview_paths(
                raw,
                plate_id,
                page_size_points,
                preview_layers,
                plate_preview_path_count,
                plate_preview_point_count,
            )
            plate_preview_path_count, plate_preview_point_count = consumed
    if not proposal_layers and not (allow_plate_only and preview_plates):
        return None
    result = {
        "schema": STRUCTURE_INPUT_CANDIDATES_SCHEMA,
        "source_sha256": source_sha256,
        "proposal_layers": proposal_layers,
        "truncated": bool(
            illustrator_result.get("proposal_layer_candidates_truncated")
            or illustrator_result.get("preview_plate_candidates_truncated")
            or len(raw_candidates) > MAX_PROPOSAL_LAYER_CANDIDATES
            or (
                isinstance(raw_plates, list)
                and len(raw_plates) > MAX_PROPOSAL_LAYER_CANDIDATES
            )
        ),
    }
    if preview_plates:
        result["preview_plates"] = preview_plates
    if page_size_points is not None and preview_layers:
        result["preview"] = {
            "schema": STRUCTURE_INPUT_PREVIEW_SCHEMA,
            "page_size_points": page_size_points,
            "layers": preview_layers,
        }
    return result


def _consume_preview_paths(
    raw: dict[str, Any],
    candidate_id: str,
    page_size_points: list[float] | None,
    preview_layers: list[dict[str, Any]],
    preview_path_count: int,
    preview_point_count: int,
) -> tuple[int, int]:
    raw_paths = raw.get("preview_paths")
    if page_size_points is None or not isinstance(raw_paths, list):
        return preview_path_count, preview_point_count
    preview_paths: list[dict[str, Any]] = []
    preview_truncated = raw.get("preview_truncated") is True
    if len(raw_paths) > MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER:
        preview_truncated = True
        raw_paths = raw_paths[:MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER]
    for raw_path in raw_paths:
        if (
            preview_path_count >= MAX_PROPOSAL_PREVIEW_PATHS
            or preview_point_count >= MAX_PROPOSAL_PREVIEW_POINTS
        ):
            preview_truncated = True
            break
        if not isinstance(raw_path, dict) or not isinstance(raw_path.get("closed"), bool):
            preview_truncated = True
            continue
        raw_points = raw_path.get("points")
        if (
            not isinstance(raw_points, list)
            or len(raw_points) < 2
            or len(raw_points) > MAX_PROPOSAL_PREVIEW_POINTS_PER_PATH
            or preview_point_count + len(raw_points) > MAX_PROPOSAL_PREVIEW_POINTS
        ):
            preview_truncated = True
            continue
        points: list[list[float]] = []
        valid_path = True
        for raw_point in raw_points:
            if (
                not isinstance(raw_point, list)
                or len(raw_point) != 6
                or any(
                    not isinstance(value, (int, float))
                    or isinstance(value, bool)
                    or not math.isfinite(float(value))
                    or abs(float(value)) > 10_000_000
                    for value in raw_point
                )
            ):
                valid_path = False
                break
            points.append([float(value) for value in raw_point])
        if not valid_path:
            preview_truncated = True
            continue
        preview_paths.append({"closed": raw_path["closed"], "points": points})
        preview_path_count += 1
        preview_point_count += len(points)
    if preview_paths:
        preview_layers.append(
            {
                "candidate_id": candidate_id,
                "paths": preview_paths,
                "truncated": preview_truncated,
            }
        )
    return preview_path_count, preview_point_count


def is_smoke_template(path: Path) -> bool:
    return "smoke" in path.stem.lower()


def production_template_paths(templates_dir: Path) -> list[Path]:
    if not templates_dir.is_dir():
        return []
    return sorted(p for p in templates_dir.glob("*.json") if p.is_file() and not is_smoke_template(p))


def page_size_matches(template: dict[str, Any], page_size: list[float]) -> bool:
    expected = template.get("expected_page_points") or []
    if len(expected) != 2 or len(page_size) != 2:
        return False
    try:
        tolerance = float(template.get("page_size_tolerance_ratio", 0.02))
    except (TypeError, ValueError):
        tolerance = 0.02
    for actual, wanted in zip(page_size, expected):
        try:
            actual_f = float(actual)
            wanted_f = float(wanted)
        except (TypeError, ValueError):
            return False
        if wanted_f <= 0 or abs(actual_f - wanted_f) / wanted_f > tolerance:
            return False
    return True


def template_label(template: dict[str, Any]) -> str:
    dims = template.get("dimensions_mm") or {}
    parts: list[str] = []
    width, depth, height = dims.get("width"), dims.get("depth"), dims.get("height")
    if width is not None and depth is not None and height is not None:
        parts.append(f"{width}×{depth}×{height}mm")
    desc = str(template.get("description") or template.get("template_id") or "").strip()
    if desc:
        parts.append(desc)
    return " ".join(parts) or "刀模"


def pick_template(assigned: Path, page_size: list[float], source: Path) -> tuple[Path, dict[str, Any]]:
    assigned_data = load_json(assigned)
    if page_size_matches(assigned_data, page_size):
        return assigned, assigned_data
    for cand in production_template_paths(assigned.parent):
        if cand.resolve() == assigned.resolve():
            continue
        data = load_json(cand)
        if page_size_matches(data, page_size):
            return cand, data
    labels = [template_label(load_json(path)) for path in production_template_paths(assigned.parent)]
    listed = "、".join(labels) if labels else "无"
    raise PipelineError(f"AI画板尺寸与模板不符：实际={page_size}，已登记=[{listed}]，文件={source}")


def resolve_from(base: Path, value: str) -> Path:
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = base / path
    return path.resolve()


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def job_fingerprint(
    source: Path,
    template_path: Path,
    product: dict[str, Any],
    extra_paths: tuple[Path, ...] = (),
) -> str:
    digest = hashlib.sha256()
    digest.update(PIPELINE_VERSION.encode("utf-8"))
    for pipeline_file in (
        Path(__file__).resolve(),
        BLENDER_SCRIPT,
        CAMERA_FRAME,
        PPT_SCRIPT,
        ILLUSTRATOR_WORKER,
        ILLUSTRATOR_JSX,
        ILLUSTRATOR_STRUCTURE_JSX,
        ILLUSTRATOR_CURVE_HELPER,
        ILLUSTRATOR_UNATTENDED_HOST,
        ILLUSTRATOR_RUNNER,
        ILLUSTRATOR_WINDOWS_RUNNER,
        ILLUSTRATOR_AGENT_CLIENT,
        ILLUSTRATOR_AGENT_SERVER,
        DIELINE_SCRIPT,
        RENDER_CONTRACT_SCRIPT,
        *STRUCTURE_V2_FILES,
        *extra_paths,
    ):
        if pipeline_file.is_file():
            digest.update(file_sha256(pipeline_file).encode("ascii"))
    digest.update(file_sha256(source).encode("ascii"))
    digest.update(file_sha256(template_path).encode("ascii"))
    digest.update(json.dumps(product, ensure_ascii=False, sort_keys=True).encode("utf-8"))
    return digest.hexdigest()


def _pipeline_contract_error(error: RenderContractError) -> PipelineError:
    return PipelineError(str(error), code=error.code)


def _apply_render_plan(job: dict[str, Any], plan: Mapping[str, Any]) -> None:
    job["render_spec"] = plan["spec"]
    job["render"] = plan["render"]
    job.update(plan["identity"])


def remap_job_outputs_to_candidate(
    job: dict[str, Any], candidate_dir: Path | str
) -> dict[str, Any]:
    """Point writable outputs at a private candidate directory.

    Assets stay on the caller-bound source root.  This does not copy stills
    back onto the source job and must not be used as a relight commit.
    """

    dest = Path(str(candidate_dir)).expanduser()
    remapped = deepcopy(job)
    remapped["project_dir"] = str(dest)
    remapped["resolved_job_path"] = str(dest / "resolved_job.json")
    remapped["cache_hit"] = False
    outputs = job.get("outputs") if isinstance(job.get("outputs"), Mapping) else {}
    remapped["outputs"] = {
        str(key): str(dest / Path(str(path)).name)
        for key, path in outputs.items()
        if str(path or "").strip()
    }
    return remapped


def apply_private_snapshot_studio_adjustment(
    snapshot: dict[str, Any],
    adjustment: Mapping[str, Any] | None,
) -> None:
    """Scale lights on the private Blender snapshot only. ``None`` is a no-op."""

    if adjustment is None:
        return
    product = float(adjustment["product_light"])
    background = float(adjustment["background_light"])
    render = dict(snapshot.get("render") or {})
    if "light_energy_scale" in render:
        render["light_energy_scale"] = round(
            float(render["light_energy_scale"]) * product, 6
        )
    if "world_strength" in render:
        render["world_strength"] = round(float(render["world_strength"]) * background, 6)
    snapshot["render"] = render
    snapshot["studio_adjustment"] = {
        "product_light": product,
        "background_light": background,
    }


def relight_commit_failpoint(stage: str, **_details: Any) -> None:
    return None


def _path_inside_project(path: Path, project_dir: Path) -> bool:
    try:
        path.resolve().relative_to(project_dir.resolve())
    except ValueError:
        return False
    return True


def _v2_required_output_name(code: str, slug: str, key: str) -> str:
    return {
        "blend": f"{code}_{slug}_white_studio.blend",
        "glb": f"{code}_{slug}.glb",
        "front_right": f"{code}_{slug}_front_right_white.png",
        "back_left": f"{code}_{slug}_back_left_white.png",
    }[key]


def _output_format_matches(path: Path, key: str) -> bool:
    with path.open("rb") as handle:
        header = handle.read(8)
    if key in {"front_right", "back_left"}:
        return header.startswith(b"\x89PNG\r\n\x1a\n")
    if key == "glb":
        return header.startswith(b"glTF")
    if key == "blend":
        return header.startswith(b"BLENDER")
    return False


def _cached_output_usable(
    path_value: Any,
    key: str,
    project_dir: Path,
    code: str,
    slug: str,
) -> bool:
    if not path_value:
        return False
    path = Path(str(path_value))
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size <= 0:
            return False
        if path.name != _v2_required_output_name(code, slug, key):
            return False
        if not _path_inside_project(path, project_dir):
            return False
        return _output_format_matches(path, key)
    except OSError:
        return False


def _cached_v2_result_usable(
    previous: Mapping[str, Any],
    fingerprint: str,
    plan: Mapping[str, Any],
    cached_plan: Mapping[str, Any] | None,
    project_dir: Path,
    code: str,
    slug: str,
    *,
    resolved_job_path: Path,
    source_ai: Path,
    template_path: Path,
) -> bool:
    if previous.get("fingerprint") != fingerprint:
        return False
    if cached_plan is None:
        return False
    if cached_plan["fingerprint_token"] != plan["fingerprint_token"]:
        return False
    try:
        bind_persisted_job_to_project(
            previous,
            project_dir=project_dir,
            resolved_job_path=resolved_job_path,
            code=code,
            slug=slug,
            source_ai=source_ai,
            template_path=template_path,
        )
        validate_job_output_contract(previous, project_dir=project_dir)
        validate_job_asset_contract(previous, project_dir=project_dir)
    except RenderContractError:
        return False
    outputs = previous.get("outputs") or {}
    required = ("blend", "glb", "front_right", "back_left")
    for key in required:
        if not _cached_output_usable(outputs.get(key), key, project_dir, code, slug):
            return False
    return True


def optional_content_layers(reader: PdfReader) -> list[str]:
    root = reader.trailer["/Root"]
    ocprops = root.get("/OCProperties")
    if not ocprops:
        return []
    ocprops = ocprops.get_object()
    return [str(ref.get_object().get("/Name")) for ref in ocprops.get("/OCGs", [])]


def make_layer_pdf(source: Path, output: Path, enabled_names: set[str]) -> None:
    reader = PdfReader(str(source))
    root = reader.trailer["/Root"]
    ocprops = root.get("/OCProperties")
    if not ocprops:
        raise PipelineError(f"AI文件没有可切换的PDF图层：{source}")
    ocprops = ocprops.get_object()
    groups = list(ocprops.get("/OCGs", []))
    enabled = []
    disabled = []
    for ref in groups:
        layer_name = str(ref.get_object().get("/Name"))
        (enabled if layer_name in enabled_names else disabled).append(ref)
    default = ocprops["/D"].get_object()
    default[NameObject("/BaseState")] = NameObject("/OFF")
    default[NameObject("/ON")] = ArrayObject(enabled)
    default[NameObject("/OFF")] = ArrayObject(disabled)
    writer = PdfWriter(clone_from=reader)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("wb") as stream:
        writer.write(stream)


def emit_stage(name: str) -> None:
    print(f"STAGE {name}", file=sys.stderr, flush=True)


def render_pdf_thumbnail(source: Path, output_dir: Path, width_px: int) -> Path:
    """pymupdf 先（杭州 Windows）；macOS 上 qlmanage 兜底。"""
    output_dir.mkdir(parents=True, exist_ok=True)
    pymupdf_error: Exception | None = None
    try:
        import pymupdf

        doc = pymupdf.open(str(source))
        try:
            if doc.page_count < 1:
                raise PipelineError("平面没有页")
            page = doc[0]
            page.set_cropbox(page.mediabox)
            width = float(page.mediabox.width)
            height = float(page.mediabox.height)
            if width <= 1 or height <= 1:
                raise PipelineError("平面页宽异常")
            zoom = float(width_px) / width
            area = width * height * zoom * zoom
            if area > MAX_RASTER_PIXELS:
                zoom = (MAX_RASTER_PIXELS / (width * height)) ** 0.5
            pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
            out = output_dir / f"{source.stem}.png"
            pix.save(str(out))
            return out
        finally:
            doc.close()
    except PipelineError:
        raise
    except Exception as err:
        pymupdf_error = err

    ql = Path("/usr/bin/qlmanage")
    if ql.is_file():
        command = [
            str(ql),
            "-t",
            "-s",
            str(width_px),
            "-o",
            str(output_dir),
            str(source),
        ]
        process = subprocess.run(command, capture_output=True, text=True)
        if process.returncode == 0:
            named = output_dir / f"{source.stem}.png"
            if named.is_file():
                return named
            candidates = sorted(output_dir.glob(f"{source.stem}*.png"), key=lambda item: item.stat().st_mtime)
            if candidates:
                return candidates[-1]
        raise PipelineError("Quick Look渲染失败")
    if pymupdf_error is not None:
        raise PipelineError("渲染平面失败")
    raise PipelineError("渲染平面失败")


def scaled_box(box: list[int] | tuple[int, ...], scale: float) -> tuple[int, ...]:
    return tuple(round(value * scale) for value in box)


def _paper_face(size: tuple[int, int]) -> Image.Image:
    w, h = max(8, int(size[0])), max(8, int(size[1]))
    return Image.new("RGB", (w, h), (248, 248, 247))


def crop_faces(print_png: Path, full_png: Path, assets_dir: Path, template: dict[str, Any]) -> dict[str, list[int]]:
    reference_width = float(template["reference_width_px"])
    face_sources = template.get("face_sources", {})
    inset = int(template.get("composite_inset_reference_px", 0))
    assets_dir.mkdir(parents=True, exist_ok=True)
    sizes: dict[str, list[int]] = {}
    with Image.open(print_png).convert("RGB") as print_image, Image.open(full_png).convert("RGB") as full_image:
        if print_image.size != full_image.size:
            raise PipelineError(
                f"印刷层与合成图尺寸不一致：{print_image.size} vs {full_image.size}"
            )
        scale = print_image.width / reference_width
        boxes: dict[str, tuple[float, float, float, float]] = {}
        explicit = template.get("face_boxes") or {}
        if explicit:
            for face, raw in explicit.items():
                if not raw or len(raw) < 4:
                    continue
                boxes[face] = (float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3]))
        else:
            panel_x = template["panel_x"]
            body_top = template["body_top"]
            body_bottom = template["body_bottom"]
            boxes = {
                "back": (panel_x[0], body_top, panel_x[1], body_bottom),
                "left": (panel_x[1], body_top, panel_x[2], body_bottom),
                "front": (panel_x[2], body_top, panel_x[3], body_bottom),
                "right": (panel_x[3], body_top, panel_x[4], body_bottom),
            }
            lid = template.get("top_lid")
            if lid and len(lid) >= 4:
                boxes["top"] = (float(lid[0]), float(lid[1]), float(lid[2]), float(lid[3]))
        for face, box in boxes.items():
            source_image = full_image if face_sources.get(face) == "composite" else print_image
            face_inset = inset if face_sources.get(face) == "composite" else 0
            x0, y0, x1, y1 = (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
            if x1 < x0:
                x0, x1 = x1, x0
            if y1 < y0:
                y0, y1 = y1, y0
            crop_box = (
                x0 + face_inset,
                y0 + face_inset,
                x1 - face_inset,
                y1 - face_inset,
            )
            crop = source_image.crop(scaled_box(crop_box, scale))
            if crop.size[0] < 2 or crop.size[1] < 2:
                continue
            output = assets_dir / f"panel_{face}.png"
            crop.save(output, compress_level=3)
            sizes[face] = list(crop.size)
        dims = template.get("dimensions_mm") or {}
        px_per_mm = scale / PT_TO_MM
        fallback = {
            "front": (dims.get("width", 40), dims.get("height", 80)),
            "back": (dims.get("width", 40), dims.get("height", 80)),
            "left": (dims.get("depth", 40), dims.get("height", 80)),
            "right": (dims.get("depth", 40), dims.get("height", 80)),
            "top": (dims.get("width", 40), dims.get("depth", 40)),
            "bottom": (dims.get("width", 40), dims.get("depth", 40)),
        }
        family = str(template.get("family") or "")
        required_print = ("front", "back") if family == "pouch" else ("front", "back", "left", "right")
        missing_print = [face for face in required_print if face not in sizes]
        if missing_print:
            raise PipelineError(f"刀线切面不完整，缺{missing_print}")
        for face, mm in fallback.items():
            if face in sizes:
                continue
            img = _paper_face((max(8, round(float(mm[0]) * px_per_mm)), max(8, round(float(mm[1]) * px_per_mm))))
            img.save(assets_dir / f"panel_{face}.png", compress_level=3)
            sizes[face] = list(img.size)
    return sizes


def run_illustrator_fallback(
    source: Path,
    project_dir: Path,
    template: dict[str, Any],
    illustrator_config: dict[str, Any],
) -> dict[str, Any]:
    app_path = Path(
        illustrator_config.get("application", str(DEFAULT_ILLUSTRATOR_APP))
    ).expanduser().resolve()
    if not app_path.exists():
        raise PipelineError(f"需要Illustrator兜底，但未找到应用：{app_path}")

    normalized_dir = project_dir / "illustrator_normalized"
    normalized_dir.mkdir(parents=True, exist_ok=True)
    config_path = normalized_dir / "illustrator_input.json"
    result_path = normalized_dir / "illustrator_result.json"
    log_path = normalized_dir / "illustrator.log"
    worker_config = {
        "application": str(app_path),
        "source_ai": str(source),
        "full_pdf": str(normalized_dir / "full.pdf"),
        "print_pdf": str(normalized_dir / "print_only.pdf"),
        "result_json": str(result_path),
        "debug_log": str(normalized_dir / "jsx_debug.log"),
        "print_layers": template["print_layers"],
        "attempt_id": uuid.uuid4().hex,
    }
    save_json(config_path, worker_config)
    timeout_seconds = int(illustrator_config.get("timeout_seconds", ILLUSTRATOR_TIMEOUT_SECONDS))
    command = [
        sys.executable,
        str(ILLUSTRATOR_WORKER),
        str(config_path),
        "--timeout",
        str(timeout_seconds),
    ]
    process = subprocess.run(command, capture_output=True, text=True)
    log_path.write_text(process.stdout + "\n" + process.stderr, encoding="utf-8")
    result: dict[str, Any] | None = None
    if result_path.is_file():
        try:
            result = load_json(result_path)
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            result = None
    if process.returncode != 0 or result is None:
        raise illustrator_export_failure(
            operation="normalize",
            returncode=process.returncode,
            stdout=process.stdout,
            stderr=process.stderr,
            result=result,
        )
    if not result.get("success"):
        raise illustrator_export_failure(
            operation="normalize",
            returncode=process.returncode,
            stdout=process.stdout,
            stderr=process.stderr,
            result=result,
        )
    return result


def _last_worker_diagnostic(*values: object) -> str:
    for value in values:
        lines = [line.strip() for line in str(value or "").splitlines() if line.strip()]
        for line in reversed(lines):
            if not line.startswith("STAGE "):
                return line[:240]
    return "Illustrator worker returned no diagnostic"


def _agent_error_payload(stderr: str) -> dict[str, Any]:
    """Read the worker's last-line JSON without rebuilding an error state machine from prose."""
    lines = [item.strip() for item in str(stderr or "").splitlines() if item.strip()]
    for line in reversed(lines):
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict) and value.get("kind") == "illustrator_agent_error":
            return value
    return {}


def illustrator_export_failure(
    *,
    operation: str,
    returncode: int,
    stdout: str = "",
    stderr: str = "",
    result: dict[str, Any] | None = None,
) -> PipelineError:
    if operation not in {"normalize", "structure"}:
        raise ValueError(f"unsupported Illustrator export operation: {operation}")
    result = dict(result or {})
    agent_error = _agent_error_payload(stderr)
    agent_code = str(agent_error.get("code") or "")
    result_error = result.get("error") or result.get("semantic_errors") or result.get("missing_outputs")
    cause = _last_worker_diagnostic(
        result_error,
        agent_error.get("message"),
        stderr,
        stdout,
        f"worker exit {returncode}",
    )
    if (
        operation == "structure"
        and returncode in (0, 4)
        and result.get("success") is False
        and result.get("failure_code") == "illustrator_open_failed"
    ):
        return PipelineError(
            "Illustrator 未能打开原稿，请重新打样。若仍失败，请联系管理员",
            code="illustrator_open_failed",
            cause=cause,
            fix="用 Illustrator 打开原稿验证，并查看杭州桌面 Illustrator 日志",
        )
    lowered = cause.lower()
    details = agent_error.get("details") if isinstance(agent_error.get("details"), dict) else {}
    diagnostic_text = " ".join(
        str(item)
        for item in (
            cause,
            details.get("diagnostic"),
            details,
            stderr,
            stdout,
        )
        if item
    ).lower()

    if agent_code == "packaging_structure_selection_stale":
        return PipelineError(
            "稿件已变化，请重新识别结构",
            code=agent_code,
            cause=cause,
            fix="从当前任务详情重新发起原稿识别",
        )
    if (
        agent_code == "illustrator_documents_open"
        or "illustrator_documents_open" in lowered
        or "no other open documents" in lowered
        or "requires no other open documents" in lowered
    ):
        return PipelineError(
            "Illustrator 还有其他稿件打开，请关闭后重新打样",
            code="illustrator_documents_open",
            cause=cause,
            fix="关闭 Illustrator 中其他文档，仅保留本次自动任务",
        )
    if agent_code == "illustrator_configuration_mismatch" or "illustrator_configuration_mismatch" in lowered:
        return PipelineError(
            "Illustrator 配置已变化，请让管理员在开工板重新扫描后再打样",
            code="illustrator_configuration_mismatch",
            cause=cause,
            fix="在杭州设置页重新扫描并采用 Illustrator 路径",
        )
    if agent_code == "illustrator_process_identity_mismatch":
        return PipelineError(
            "Illustrator 进程与开工板路径不一致，请让管理员处理后重试",
            code="illustrator_process_identity_mismatch",
            cause=cause,
            fix="关闭异常 Illustrator 进程，在杭州设置页重新扫描后重试",
        )
    if agent_code in {"illustrator_agent_faulted", "illustrator_recovery_failed"}:
        return PipelineError(
            "Illustrator 自动清理失败，请让管理员确认桌面稿件后重启代理",
            code=agent_code,
            cause=cause,
            fix="确认并关闭残留稿件，再重新登录杭州电脑或重启桌面代理",
        )
    if agent_code in {
        "illustrator_agent_offline",
        "illustrator_agent_wrong_session",
        "illustrator_agent_wrong_platform",
        "illustrator_no_window",
    } or any(
        code in lowered
        for code in (
            "illustrator_agent_offline",
            "illustrator_agent_wrong_session",
            "illustrator_agent_wrong_platform",
            "illustrator_no_window",
        )
    ):
        return PipelineError(
            "Illustrator 桌面代理未在线，请让管理员登录杭州电脑后重新打样",
            code="illustrator_agent_offline",
            cause=cause,
            fix="保持管理员登录在交互桌面；不要从 Session 0 服务直接启动 Illustrator",
        )
    if agent_code == "illustrator_agent_protocol_error":
        return PipelineError(
            "Illustrator 桌面代理通信异常，请让管理员重启代理后重试",
            code="illustrator_agent_protocol_error",
            cause=cause,
            fix="重新登录杭州电脑以重启桌面代理；仍失败由管理员查看代理日志",
        )
    if agent_code == "illustrator_not_found":
        return PipelineError(
            "没有找到 Illustrator，请让管理员在开工板重新扫描",
            code="illustrator_not_found",
            cause=cause,
            fix="在杭州电脑设置页重新扫描 Illustrator 后再打样",
        )
    if agent_code in {"illustrator_timeout", "illustrator_save_timeout"} or returncode == 3 or "timed out" in lowered or "timeout" in lowered:
        return PipelineError(
            "这一单处理超时，请稍后重试",
            code="illustrator_timeout",
            cause=cause,
            fix="重稿保存 PDF 可能超过数分钟；不要清围栏，等桌面空闲后再试",
        )
    if "javascript code was missing" in diagnostic_text:
        return PipelineError(
            "桌面 Illustrator 没能加载导出脚本（JavaScript code was missing），请关掉 Illustrator 后重试",
            code="illustrator_bridge_failed",
            cause=cause,
            fix="关掉 Illustrator 后重试；仍失败由管理员查看桌面代理日志",
        )
    if agent_code in {
        "illustrator_bridge_missing",
        "illustrator_bridge_failed",
        "illustrator_agent_internal_error",
        "illustrator_agent_invalid_request",
        "illustrator_agent_path_denied",
        "illustrator_agent_file_missing",
        "illustrator_agent_invalid_json",
    } or any(
        code in lowered
        for code in (
            "illustrator_bridge_missing",
            "illustrator_bridge_failed",
            "illustrator_agent_internal_error",
        )
    ):
        return PipelineError(
            "Illustrator 桌面桥执行失败，请重新打样",
            code="illustrator_bridge_failed",
            cause=cause,
            fix="确认交互桌面无许可或恢复弹窗；仍失败由管理员查看任务日志",
        )
    if (
        agent_code == "illustrator_unavailable"
        or returncode == 6
        or "com unavailable" in lowered
        or "warm-up failed" in lowered
        or "launch failed" in lowered
        or "probe" in lowered
    ):
        return PipelineError(
            "Illustrator 没有启动成功，请让管理员登录杭州电脑后重试",
            code="illustrator_unavailable",
            cause=cause,
            fix="确认桌面代理在线，且 Illustrator 没有许可、恢复或模态弹窗",
        )
    if operation == "structure" and any(
        marker in lowered
        for marker in (
            "print_layers must",
            "configured artwork layer not found",
            "cannot set artwork layer visibility",
            "cannot fully restore artwork layers",
        )
    ):
        return PipelineError(
            print_layer_failure_message(result.get("layers") if isinstance(result, dict) else None),
            code="illustrator_artwork_layers_invalid",
            cause=cause,
            fix="确认印刷层名称；没有「印刷」时只能有一层非刀版/工艺顶层。拼合「图层 1」请换未拼合源稿",
        )
    if returncode == 5 or result.get("missing_outputs"):
        return PipelineError(
            "Illustrator 导出结果不完整，请重新打样",
            code="illustrator_output_incomplete",
            cause=cause,
            fix="重试一次；仍失败由管理员查看该任务的 Illustrator 日志",
        )
    if operation == "structure" and result and (
        not result.get("success") or result.get("semantic_errors")
    ):
        return PipelineError(
            "Illustrator 没有读到完整结构语义，请检查结构标记后重试",
            code="illustrator_structure_invalid",
            cause=cause,
            fix="检查 packaging:cut/crease 与六面标记，修正后重新打样",
        )
    if operation == "structure":
        return PipelineError(
            "Illustrator 结构语义导出失败，请重新打样",
            code="illustrator_structure_export_failed",
            cause=cause,
            fix="确认结构标记与交互桌面状态；仍失败由管理员查看任务日志",
        )
    return PipelineError(
        "Illustrator 标准化失败，请重新打样",
        code="illustrator_normalize_failed",
        cause=cause,
        fix="确认交互桌面状态；仍失败由管理员查看任务日志",
    )


def run_illustrator_structure_export(
    source: Path,
    project_dir: Path,
    illustrator_config: dict[str, Any],
    semantic_assignments: dict[str, Any] | None = None,
    proposal_layers: list[str] | None = None,
    print_layers: list[str] | None = None,
    source_sha256: str | None = None,
    allow_mixed_dieline: bool = False,
    attempt_id: str | None = None,
    source_rescan: bool = False,
    mixed_dieline_only: bool = False,
) -> dict[str, Any]:
    """Export a primary structure or a separate mixed dieline candidate."""
    app_path = Path(
        illustrator_config.get("application", str(DEFAULT_ILLUSTRATOR_APP))
    ).expanduser().resolve()
    if not app_path.exists():
        raise PipelineError(
            "没有找到 Illustrator，请让管理员在开工板重新扫描",
            code="illustrator_not_found",
            cause=f"configured Illustrator path does not exist: {app_path}",
            fix="在杭州电脑设置页重新扫描 Illustrator 后再打样",
        )
    if not isinstance(print_layers, list):
        raise PipelineError(
            "渲染配置没有声明印刷图层，无法安全生成贴图",
            code="packaging_print_layers_missing",
            cause="print_layers must be a non-empty list",
            fix="在对应包装模板中声明稿件现有的顶层印刷图层，再重新打样",
        )
    normalized_print_layers = [
        str(value) for value in print_layers if str(value).strip()
    ]
    if not normalized_print_layers:
        raise PipelineError(
            "渲染配置没有声明印刷图层，无法安全生成贴图",
            code="packaging_print_layers_missing",
            cause="print_layers must be a non-empty list",
            fix="在对应包装模板中声明稿件现有的顶层印刷图层，再重新打样",
        )
    attempt_id = attempt_id or uuid.uuid4().hex
    normalized_dir = project_dir / "illustrator_semantic"
    if mixed_dieline_only:
        normalized_dir /= f"mixed-{attempt_id}"
    normalized_dir.mkdir(parents=True, exist_ok=True)
    config_path = normalized_dir / "illustrator_input.json"
    result_path = normalized_dir / "illustrator_result.json"
    log_path = normalized_dir / "illustrator.log"
    current_source_sha256 = file_sha256(source)
    expected_source_sha256 = str(source_sha256 or current_source_sha256).strip().lower()
    if (
        len(expected_source_sha256) != 64
        or any(character not in "0123456789abcdef" for character in expected_source_sha256)
        or expected_source_sha256 != current_source_sha256
    ):
        raise PipelineError(
            "稿件已变化，请重新识别结构",
            code="packaging_structure_selection_stale",
            cause="Illustrator export source no longer matches the preflight SHA-256",
            fix="重新识别当前稿件，不要沿用旧稿的结构选择",
        )
    worker_config = {
        "application": str(app_path),
        "source_ai": str(source),
        "source_sha256": expected_source_sha256,
        "full_pdf": str(normalized_dir / "full.pdf"),
        "print_pdf": str(normalized_dir / "artwork.pdf"),
        "structure_json": str(normalized_dir / "structure.json"),
        "result_json": str(result_path),
        "debug_log": str(normalized_dir / "jsx_debug.log"),
        "attempt_id": attempt_id,
        "semantic_assignments": semantic_assignments or {},
        "proposal_layers": [str(value) for value in (proposal_layers or []) if str(value).strip()],
        "print_layers": normalized_print_layers,
    }
    mixed_paths = {}
    if source_rescan:
        worker_config["source_rescan"] = True
    if mixed_dieline_only:
        worker_config["mixed_dieline_only"] = True
        worker_config.pop("full_pdf")
        worker_config["print_pdf"] = str(normalized_dir / f"mixed-{attempt_id}.pdf")
    else:
        worker_config["deboss_pdf"] = str(normalized_dir / f"deboss-{attempt_id}.pdf")
    if allow_mixed_dieline and not source_rescan and not proposal_layers and not semantic_assignments:
        mixed_paths = {
            "mixed_structure_json": normalized_dir / f"mixed-{attempt_id}.json",
            "mixed_print_pdf": normalized_dir / f"mixed-{attempt_id}.pdf",
        }
        worker_config.update({key: str(path) for key, path in mixed_paths.items()})
    save_json(config_path, worker_config)
    timeout_seconds = int(illustrator_config.get("timeout_seconds", ILLUSTRATOR_TIMEOUT_SECONDS))
    process = subprocess.run(
        [
            sys.executable,
            str(ILLUSTRATOR_WORKER),
            str(config_path),
            "--timeout",
            str(timeout_seconds),
        ],
        capture_output=True,
        text=True,
    )
    log_path.write_text(process.stdout + "\n" + process.stderr, encoding="utf-8")
    result: dict[str, Any] | None = None
    if result_path.is_file():
        try:
            result = load_json(result_path)
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            result = None
    if not isinstance(result, dict) or result.get("attempt_id") != worker_config["attempt_id"]:
        result = None
    if process.returncode != 0 or result is None:
        raise illustrator_export_failure(
            operation="structure",
            returncode=process.returncode,
            stdout=process.stdout,
            stderr=process.stderr,
            result=result,
        )
    if mixed_dieline_only and result.get("success") and result.get("mixed_dieline_found") is False:
        return {}
    required = ("print_pdf", "structure_json") if mixed_dieline_only else ("full_pdf", "print_pdf", "structure_json")
    missing = [
        key
        for key in required
        if result.get(key) != worker_config[key] or not Path(worker_config[key]).is_file()
    ]
    if not result.get("success") or missing:
        detail = dict(result)
        if missing:
            detail["missing_outputs"] = missing
        raise illustrator_export_failure(
            operation="structure",
            returncode=process.returncode,
            stdout=process.stdout,
            stderr=process.stderr,
            result=detail,
        )
    if mixed_dieline_only:
        return {"mixed_structure_json": result["structure_json"], "mixed_print_pdf": result["print_pdf"]}
    if not mixed_paths or not all(
        result.get(key) == worker_config.get(key) == str(path) and path.is_file()
        for key, path in mixed_paths.items()
    ):
        for key in ("mixed_structure_json", "mixed_print_pdf"):
            result.pop(key, None)
    if result.get("deboss_pdf") != worker_config["deboss_pdf"] or not Path(worker_config["deboss_pdf"]).is_file():
        result.pop("deboss_pdf", None)
    return result


def _bound_deboss_plate(
    export: Mapping[str, Any] | None,
    resolution_path: Path,
    source_sha256: str,
    artwork_pdf: Path,
) -> dict[str, str] | None:
    plate_dir = resolution_path.parent / "illustrator_semantic"
    try:
        if export is not None:
            name = Path(str(export.get("deboss_pdf") or "")).name
            proof = None
        else:
            previous = load_json(resolution_path)
            proof = previous.get("deboss_plate") if isinstance(previous, dict) else None
            if not isinstance(proof, dict) or proof.get("source_sha256") != source_sha256:
                return None
            name = proof.get("pdf")
        if not isinstance(name, str) or not re.fullmatch(r"deboss-[0-9a-f]{32}\.pdf", name):
            return None
        plate = plate_dir / name
        if plate.is_symlink() or not plate.is_file() or plate.resolve().parent != plate_dir:
            return None
        binding = {
            "pdf": name,
            "source_sha256": source_sha256,
            "artwork_sha256": file_sha256(artwork_pdf),
            "pdf_sha256": file_sha256(plate),
        }
        return binding if proof is None or proof == binding else None
    except (OSError, ValueError):
        return None


def _legacy_project_file(path: Path) -> Path:
    if not path.is_file() or path.resolve() != path or path.stat().st_size == 0:
        raise ValueError("旧预检文件缺失或位置不符")
    return path


def _legacy_native_result(
    artwork: Path, sidecar: Path, source: Path, source_sha256: str, print_layers: list[str],
    assignments: Mapping[str, Any], proposal_layers: list[str] | None,
) -> dict[str, Any] | None:
    native = artwork.parent
    input_path = _legacy_project_file(native / "illustrator_input.json")
    result_path = _legacy_project_file(native / "illustrator_result.json")
    request, result = load_json(input_path), load_json(result_path)
    if not isinstance(request, dict) or not isinstance(result, dict):
        return None
    attempt_id = request.get("attempt_id")
    if (
        not isinstance(attempt_id, str)
        or not re.fullmatch(r"[a-f0-9]{32}", attempt_id)
        or result.get("attempt_id") != attempt_id
        or result.get("success") is not True
        or request.get("request_kind", "structure") != "structure"
        or request.get("mixed_dieline_only")
        or request.get("result_json") != str(result_path)
        or request.get("source_sha256") != source_sha256
        or result.get("source_sha256", source_sha256) != source_sha256
        or request.get("print_layers") != print_layers
        or request.get("semantic_assignments", {}) != assignments
        or (proposal_layers is not None and request.get("proposal_layers") != proposal_layers)
    ):
        return None
    paths = {
        "source_ai": source,
        "structure_json": sidecar,
        "print_pdf": artwork,
        "full_pdf": _legacy_project_file(native / "full.pdf"),
    }
    return result if all(request.get(key) == result.get(key) == str(path) for key, path in paths.items()) else None


def _same_preview_pixels(published: Path, rendered: Path) -> bool:
    with Image.open(published, formats=["PNG"]) as left, Image.open(rendered, formats=["PNG"]) as right:
        if left.size != right.size or left.width * left.height > MAX_RASTER_PIXELS:
            return False
        for y in range(0, left.height, 128):
            strip = (0, y, left.width, min(y + 128, left.height))
            if left.crop(strip).convert("RGBA").tobytes() != right.crop(strip).convert("RGBA").tobytes():
                return False
        return True


def _legacy_artwork_sha256(
    previous: dict[str, Any], source_sha256: str, artwork: Path, preview: Path,
) -> str | None:
    deboss = previous.get("deboss_plate")
    if isinstance(deboss, dict) and "artwork_sha256" in deboss:
        digest = file_sha256(artwork)
        return digest if deboss.get("source_sha256") == source_sha256 and deboss["artwork_sha256"] == digest else None
    with tempfile.TemporaryDirectory(prefix="legacy-white-preview-") as directory:
        rendered = render_pdf_thumbnail(artwork, Path(directory), width_px=5_600)
        if not _same_preview_pixels(preview, rendered):
            return None
    return file_sha256(artwork)


def _white_preview_fields(
    resolution: ResolutionResult, export: Mapping[str, Any] | None, source: Path, source_sha256: str,
    artwork: Path, print_layers: list[str], *, artwork_sha256: str | None = None,
) -> dict[str, Any]:
    fields: dict[str, Any] = {"white_preview_checked": True}
    if resolution.white_preview_geometry is None or resolution.structure is None:
        return fields
    candidate, problem = bind_native_artwork(
        resolution.white_preview_geometry, resolution.structure, export,
        source, source_sha256, artwork, artwork_sha256 or file_sha256(artwork), print_layers,
    )
    if candidate is not None:
        fields["white_preview"] = candidate
    elif problem is not None:
        fields["white_preview_problem"] = problem
    return fields


def _reuse_legacy_white_preview(
    source: Path, source_sha256: str, project: Path, job_dir: Path, code: str, print_layers: list[str],
    product: Mapping[str, Any],
) -> None:
    if not re.fullmatch(r"[a-f0-9]{8}", code) or project != job_dir / code or not source.is_relative_to(job_dir):
        return
    hold_code = SnapLockClosure.FOLD_ORDER_REQUIRED.value
    try:
        resolution_path = _legacy_project_file(project / "structure_resolution.json")
        previous = load_json(resolution_path)
        if not isinstance(previous, dict) or previous.get("status") != "unsupported" or previous.get("code") != hold_code:
            return
        saved = previous.get("structure")
        if not isinstance(saved, dict) or load_structure(saved)["source"]["sha256"] != source_sha256:
            return
        artwork = _legacy_project_file(project / "illustrator_semantic" / "artwork.pdf")
        sidecar = _legacy_project_file(project / "illustrator_semantic" / "structure.json")
        preview = _legacy_project_file(project / "structure_preview" / "artwork.png")
        export = _legacy_native_result(
            artwork, sidecar, source, source_sha256, print_layers,
            product.get("semantic_assignments") or {}, product.get("proposal_layers"),
        )
        if export is None:
            return
        resolution = resolve_structure(source, sidecar=sidecar)
        if (
            resolution.status != "unsupported"
            or resolution.code != hold_code
            or resolution.structure is None
            or resolution.structure["structure_hash"] != saved.get("structure_hash")
        ):
            return
        artwork_sha256 = _legacy_artwork_sha256(previous, source_sha256, artwork, preview)
        if artwork_sha256 is None:
            return
    except (OSError, ValueError, PipelineError):
        return
    previous.pop("white_preview", None)
    previous.pop("white_preview_problem", None)
    previous.update(_white_preview_fields(
        resolution, export, source, source_sha256, artwork, print_layers, artwork_sha256=artwork_sha256,
    ))
    save_json(resolution_path, previous)
    raise PipelineHold(
        status=resolution.status,
        code=hold_code,
        message=resolution.message or "包装结构需要人工确认。",
        resolution_path=resolution_path,
        details={
            "artwork_pdf": str(artwork),
            "artwork_preview": str(preview),
            "structure_sidecar": str(sidecar),
            "source_sha256": source_sha256,
        },
    )


def _resolve_mixed_dieline(
    source: Path,
    export: dict[str, Any],
    project_dir: Path,
) -> tuple[ResolutionResult, Path, Path, Path] | None:
    mixed_structure = export.get("mixed_structure_json")
    mixed_artwork = export.get("mixed_print_pdf")
    if not mixed_structure or not mixed_artwork:
        return None
    sidecar = Path(mixed_structure)
    artwork = Path(mixed_artwork)
    resolution = resolve_structure(source, sidecar=sidecar, cache_dir=project_dir / "structure_cache")
    topology = resolution.topology or {}
    proposals = topology.get("net_proposals", [])
    diagnostics = topology.get("proposal_diagnostics", {})
    if (
        resolution.code != "structure_face_mapping_incomplete"
        or len(proposals) != 1
        or diagnostics.get("components_noded") != 1
        or diagnostics.get("diagnostics", {}).get("ignored_open_components") != 0
    ):
        return None
    face_ids = set(proposals[0]["face_ids"])
    face_points = [face["points_mm"] for face in topology["face_proposal"] if face["id"] in face_ids]
    if len(face_points) != len(face_ids):
        return None
    try:
        structure = load_structure(sidecar)
    except (OSError, ValueError):
        return None
    if not stroke_proposal_clears_face_interiors(structure, face_points):
        return None
    try:
        validate_proposal_artwork(artwork, structure["source"].get("page_size"), face_points)
        preview = render_pdf_thumbnail(artwork, project_dir / "structure_preview", width_px=5_600)
    except (ArtworkMappingError, PipelineError, OSError):
        return None
    return resolution, sidecar, artwork, preview


def _can_resolve_mixed_dieline(resolution: ResolutionResult, source_rescan: bool) -> bool:
    if resolution.status != "review_required" or (resolution.topology or {}).get("net_proposals"):
        return False
    if source_rescan:
        return resolution.code in json.loads(SOURCE_RECOVERY_CODES.read_text(encoding="utf-8"))
    return resolution.code == "structure_semantics_missing"


def _rescan_mixed_dieline(
    source: Path,
    source_sha256: str,
    project_dir: Path,
    print_layers: list[str] | None,
    illustrator_config: dict[str, Any],
    started: float,
    attempt: StructureRecognitionAttempt,
) -> tuple[ResolutionResult, Path, Path, Path] | None:
    # Leave time to publish the primary diagnosis even if the alternate bridge is slow.
    timeout = int(illustrator_config.get("timeout_seconds", ILLUSTRATOR_TIMEOUT_SECONDS))
    remaining = int(timeout - (time.perf_counter() - started)) - 60
    if sys.platform == "win32":
        # The pipe client can wait this long to connect and again for its reply.
        remaining //= 2
    if remaining < 60:
        attempt.mixed_dieline = {"outcome": "skipped", "code": "time_budget_exhausted"}
        return None
    attempt.record("mixed_dieline_export", "running")
    try:
        export = run_illustrator_structure_export(
            source,
            project_dir,
            {**illustrator_config, "timeout_seconds": remaining},
            print_layers=print_layers,
            source_sha256=source_sha256,
            source_rescan=True,
            mixed_dieline_only=True,
        )
    except (OSError, PipelineError) as error:
        code = error.code if isinstance(error, PipelineError) else "illustrator_export_error"
        attempt.mixed_dieline = {"outcome": "failed", "code": code}
        if code == "packaging_structure_selection_stale":
            attempt.record("mixed_dieline_export", "failed", code=code)
            raise
        return None
    mixed = _resolve_mixed_dieline(source, export, project_dir)
    outcome = "accepted" if mixed is not None else "rejected" if export else "unavailable"
    attempt.mixed_dieline = {"outcome": outcome}
    return mixed


def preflight_product_v2(
    product: dict[str, Any],
    manifest_dir: Path,
    output_root: Path,
    force: bool,
    illustrator_config: dict[str, Any],
    *,
    reuse_legacy_white_preview: bool = False,
) -> dict[str, Any]:
    started = time.perf_counter()
    source = resolve_from(manifest_dir, product["source_ai"])
    template_path = resolve_from(manifest_dir, product["template"])
    if not source.is_file():
        raise PipelineError(f"找不到AI文件：{source}")
    if not template_path.is_file():
        raise PipelineError(f"找不到渲染配置：{template_path}")
    source_sha256 = file_sha256(source)
    source_rescan = _source_rescan_requested(product, source_sha256)
    semantic_assignments = product.get("semantic_assignments")
    template = load_json(template_path)
    code = str(product["code"])
    slug = str(product["slug"])
    project_dir = (output_root / code).resolve()
    assets_dir = project_dir / "assets"
    project_dir.mkdir(parents=True, exist_ok=True)

    sidecar_value = product.get("structure_sidecar")
    structure_sidecar = resolve_from(manifest_dir, sidecar_value) if sidecar_value else None
    artwork_value = product.get("artwork_pdf")
    artwork_pdf = resolve_from(manifest_dir, artwork_value) if artwork_value else None
    if reuse_legacy_white_preview and not sidecar_value and not artwork_value and not source_rescan:
        _reuse_legacy_white_preview(
            source, source_sha256, project_dir, manifest_dir, code, template.get("print_layers") or [], product,
        )
    illustrator_result: dict[str, Any] | None = None
    attempt = None
    if artwork_pdf is None:
        if not bool(illustrator_config.get("enabled", True)):
            raise PipelineError("V2 需要对象级清理后的 artwork PDF，但 Illustrator 已禁用")
        if "proposal_layers" in product:
            # A legacy layer may only enter proposal mode after an explicit,
            # source-bound human selection.  Do not replace it with OCG or
            # filename heuristics.
            proposal_layers = explicit_proposal_layers(
                product["proposal_layers"],
                product.get("proposal_source_sha256"),
                source_sha256,
            )
        else:
            proposal_layers = []
        attempt = StructureRecognitionAttempt(output_root, project_dir, source_sha256)
        attempt.record("illustrator_export", "running")
        try:
            illustrator_result = run_illustrator_structure_export(
                source,
                project_dir,
                illustrator_config,
                semantic_assignments=semantic_assignments,
                proposal_layers=proposal_layers,
                print_layers=template.get("print_layers"),
                source_sha256=source_sha256,
                allow_mixed_dieline=structure_sidecar is None,
                attempt_id=attempt.id,
                source_rescan=source_rescan,
            )
        except Exception as error:
            code = error.code if isinstance(error, PipelineError) else "illustrator_export_error"
            attempt.record("illustrator_export", "failed", code=code)
            raise
        attempt.record("structure_resolution", "running")
        artwork_pdf = Path(illustrator_result["print_pdf"])
        if structure_sidecar is None:
            structure_sidecar = Path(illustrator_result["structure_json"])
            factory_hold = factory_input_hold(
                source,
                illustrator_result.get("layers"),
                product,
            )
            if factory_hold is not None:
                hold_code, hold_message = factory_hold
                attempt.record("structure_resolution", "unresolved", code=hold_code)
                resolution_path = project_dir / "structure_resolution.json"
                save_json(
                    resolution_path,
                    {
                        "status": "unsupported",
                        "code": hold_code,
                        "message": hold_message,
                        "source_sha256": source_sha256,
                    },
                )
                artwork_preview = render_pdf_thumbnail(
                    artwork_pdf,
                    project_dir / "structure_preview",
                    width_px=5_600,
                )
                raise PipelineHold(
                    status="unsupported",
                    code=hold_code,
                    message=hold_message,
                    resolution_path=resolution_path,
                    details={
                        "artwork_pdf": str(artwork_pdf),
                        "artwork_preview": str(artwork_preview),
                        "structure_sidecar": str(structure_sidecar),
                        "source_sha256": source_sha256,
                    },
                )
    if not artwork_pdf.is_file():
        raise PipelineError(f"对象清理后的 artwork PDF 不存在：{artwork_pdf}")

    flat_hint = flat_pouch_hint(
        source,
        illustrator_result.get("layers") if illustrator_result else [],
        product,
    )
    resolution = resolve_structure(
        source,
        sidecar=structure_sidecar,
        cache_dir=project_dir / "structure_cache",
        flat_hint=flat_hint,
    )
    mixed = None
    artwork_preview = None
    if attempt is not None and not semantic_assignments and _can_resolve_mixed_dieline(resolution, source_rescan):
        if source_rescan:
            mixed = _rescan_mixed_dieline(
                source, source_sha256, project_dir, template.get("print_layers"), illustrator_config, started, attempt,
            )
        elif illustrator_result is not None:
            mixed = _resolve_mixed_dieline(source, illustrator_result, project_dir)
        if mixed is not None:
            resolution, structure_sidecar, artwork_pdf, artwork_preview = mixed
    if source_rescan:
        try:
            current_sha256 = file_sha256(source)
        except FileNotFoundError:
            current_sha256 = ""
        _source_rescan_requested(product, current_sha256)
    candidate_export = illustrator_result
    if mixed is not None and illustrator_result is not None:
        candidate_export = {**illustrator_result, "proposal_layer_candidates": []}
    input_candidates = structure_input_candidates(candidate_export, source_sha256, allow_plate_only=True)
    if resolution.code == FLAT_POUCH_OUTLINE_UNVERIFIED and input_candidates and input_candidates["proposal_layers"]:
        resolution = replace(resolution, status="review_required")
    resolution_path = project_dir / "structure_resolution.json"
    resolution_payload = resolution.as_dict()
    deboss_plate = _bound_deboss_plate(illustrator_result, resolution_path, source_sha256, artwork_pdf)
    if deboss_plate is not None:
        resolution_payload["deboss_plate"] = deboss_plate
    if input_candidates is not None:
        resolution_payload["input_candidates"] = input_candidates
    if resolution.code == SnapLockClosure.FOLD_ORDER_REQUIRED.value:
        resolution_payload.update(_white_preview_fields(
            resolution,
            illustrator_result if mixed is None else None, source, source_sha256,
            artwork_pdf, template.get("print_layers") or [],
        ))
    save_json(resolution_path, resolution_payload)
    if attempt is not None:
        attempt.record_resolution(resolution)
    if resolution.flat_pouch and resolution.structure is not None:
        artwork_preview = (
            project_dir / "structure_preview" / "flat_pouch.png" if len(resolution.flat_pouch) == 2 else None
        )
        try:
            face_sizes = render_flat_pouch_faces(
                artwork_pdf, resolution.flat_pouch, resolution.structure["source"]["page_size"], assets_dir,
                preview_path=artwork_preview,
            )
        except ArtworkMappingError as error:
            if attempt is not None:
                attempt.record("flat_pouch_render", "failed", code=error.code)
            raise PipelineError(str(error), code=error.code, cause="袋片印刷面生成失败") from error
        if attempt is not None:
            attempt.record("flat_pouch_render", "completed", faces=len(face_sizes))
        return {
            "pipeline_version": PIPELINE_VERSION,
            "code": code,
            "slug": slug,
            "display_name": product["display_name"],
            "project_dir": str(project_dir),
            "structure_engine": "v2",
            "flat_pouch_faces": len(face_sizes),
            "structure_source_sha256": source_sha256,
            **({"structure_artwork_preview_path": str(artwork_preview)} if artwork_preview else {}),
            "face_texture_sizes": face_sizes,
            "preflight_elapsed_s": round(time.perf_counter() - started, 4),
            "structure_resolution_path": str(resolution_path),
            "normalized_print_pdf": str(artwork_pdf),
            "normalized_structure_sidecar": str(structure_sidecar),
            "assets": {role: str(assets_dir / f"panel_{role}.png") for role in face_sizes},
            "outputs": {},
        }
    if resolution.status != "ready" or resolution.resolved is None:
        artwork_preview = artwork_preview or render_pdf_thumbnail(
            artwork_pdf,
            project_dir / "structure_preview",
            width_px=5_600,
        )
        raise PipelineHold(
            status=resolution.status,
            code=resolution.code or "structure_review_required",
            message=resolution.message or "包装结构需要人工确认。",
            resolution_path=resolution_path,
            details={
                "artwork_pdf": str(artwork_pdf),
                "artwork_preview": str(artwork_preview),
                "structure_sidecar": str(structure_sidecar) if structure_sidecar else None,
                "source_sha256": source_sha256,
            },
        )
    structure_job = resolution.resolved
    # Preserve the complete accepted net before sampling individual faces.
    from structure_v2.unfolded_print import produce_unfolded_source
    unfolded_source = project_dir / "unfolded-source.json"
    unfolded_source.unlink(missing_ok=True)
    produce_unfolded_source(resolution_payload, source, unfolded_source, template.get("print_layers"))
    result_path = project_dir / "pipeline_result.json"
    previous = load_json(result_path) if (not force and result_path.is_file()) else None
    try:
        plan, cached_plan = render_plan_for_new_job_and_persisted_result(
            structure_job,
            template.get("render_profile_id"),
            template.get("output_request"),
            previous,
        )
    except RenderContractError as error:
        raise _pipeline_contract_error(error) from error
    fingerprint_paths = [template_path, artwork_pdf]
    if structure_sidecar is not None:
        fingerprint_paths.append(structure_sidecar)
    deboss_pdf = None
    if deboss_plate is not None and supports_deboss(plan["spec"]):
        deboss_pdf = project_dir / "illustrator_semantic" / deboss_plate["pdf"]
        fingerprint_paths.append(deboss_pdf)
    fingerprint_inputs = {
        **product,
        "structure_hash": structure_job["structure_hash"],
        "render_plan_token": plan["fingerprint_token"],
    }
    fingerprint = job_fingerprint(source, template_path, fingerprint_inputs, extra_paths=tuple(fingerprint_paths))
    if previous is not None and _cached_v2_result_usable(
        previous,
        fingerprint,
        plan,
        cached_plan,
        project_dir,
        code,
        slug,
        resolved_job_path=project_dir / "resolved_job.json",
        source_ai=source,
        template_path=template_path,
    ):
        previous["cache_hit"] = True
        previous["preflight_elapsed_s"] = round(time.perf_counter() - started, 4)
        return previous

    sampling_report: dict[str, Any] = {}
    sampling = {
        "raster_width_px": int(plan["sampling"]["legacy_raster_width_px"]),
        "minimum_face_pixels_per_mm": float(plan["sampling"]["minimum_face_pixels_per_mm"]),
        "max_raster_pixels": int(plan["sampling"]["maximum_face_pixels"]),
        "sampling_strategy": str(plan["sampling"].get("strategy") or "minimum-floor-v1"),
        "face_target_pixels_per_mm": plan.get(
            "preferred_face_pixels_per_mm", plan["sampling"].get("per_face_target_pixels_per_mm"),
        ),
        "projection": plan.get("projection"),
    }
    face_sizes = render_face_assets(
        artwork_pdf,
        structure_job,
        assets_dir,
        sampling_report=sampling_report,
        **sampling,
    )
    deboss = DebossTextures({}, {})
    if deboss_pdf is not None:
        try:
            deboss = render_deboss_textures(deboss_pdf, structure_job, assets_dir, **sampling)
        except (ArtworkMappingError, OSError) as error:
            print(f"{code} 激凹工艺板跳过：{error}", file=sys.stderr, flush=True)
            resolution_payload.pop("deboss_plate")
            save_json(resolution_path, resolution_payload)
            fingerprint_paths.remove(deboss_pdf)
            fingerprint = job_fingerprint(source, template_path, fingerprint_inputs, extra_paths=tuple(fingerprint_paths))
    reader = PdfReader(str(artwork_pdf))
    media = reader.pages[0].mediabox
    page_size = [float(media.width), float(media.height)]
    resolved = {
        "pipeline_version": PIPELINE_VERSION,
        "fingerprint": fingerprint,
        "cache_hit": False,
        "code": code,
        "slug": slug,
        "display_name": product["display_name"],
        "source_ai": str(source),
        "template_path": str(template_path),
        "template_id": template.get("template_id", "v2-render-profile"),
        "project_dir": str(project_dir),
        "assets_dir": str(assets_dir),
        "dimensions_mm": structure_job["dimensions_mm"],
        "packaging_family": structure_job.get("packaging_family"),
        "glb_tolerance_mm": template.get("glb_tolerance_mm", 0.5),
        "page_size_points": page_size,
        "layers": illustrator_result.get("layers", []) if illustrator_result else [],
        "face_texture_sizes": face_sizes,
        "face_sampling": sampling_report or None,
        "preflight_elapsed_s": round(time.perf_counter() - started, 4),
        "input_mode": "illustrator_semantic" if illustrator_result else "semantic_sidecar",
        "structure_engine": "v2",
        "structure_schema": structure_job["structure_schema"],
        "structure_hash": structure_job["structure_hash"],
        "structure_cache_hit": resolution.cache_hit,
        "structure_resolution_path": str(resolution_path),
        "illustrator_invoked": bool(illustrator_result),
        "illustrator_version": illustrator_result.get("illustrator_version") if illustrator_result else None,
        "illustrator_elapsed_s": illustrator_result.get("worker_elapsed_s", 0) if illustrator_result else 0,
        "normalized_full_pdf": illustrator_result.get("full_pdf") if illustrator_result else None,
        "normalized_print_pdf": str(artwork_pdf),
        "normalized_structure_sidecar": str(structure_sidecar) if structure_sidecar else None,
        "assets": {
            face: str(assets_dir / f"panel_{face}.png")
            for face in ("front", "right", "back", "left", "top", "bottom")
        },
        "outputs": {
            "blend": str(project_dir / f"{code}_{slug}_white_studio.blend"),
            "glb": str(project_dir / f"{code}_{slug}.glb"),
            "front_right": str(project_dir / f"{code}_{slug}_front_right_white.png"),
            "back_left": str(project_dir / f"{code}_{slug}_back_left_white.png"),
            "front_right_ground": str(project_dir / f"{code}_{slug}_front_right_ground.png"),
            "back_left_ground": str(project_dir / f"{code}_{slug}_back_left_ground.png"),
            "front_right_set": str(project_dir / f"{code}_{slug}_front_right_set.png"),
            "back_left_set": str(project_dir / f"{code}_{slug}_back_left_set.png"),
        },
    }
    resolved_path = project_dir / "resolved_job.json"
    if deboss.normals:
        resolved["deboss_normals"] = deboss.normals
    if deboss.face_assets:
        resolved["deboss_face_assets"] = deboss.face_assets
    resolved["resolved_job_path"] = str(resolved_path)
    _apply_render_plan(resolved, plan)
    save_json(resolved_path, resolved)
    return resolved


def preflight_product(
    product: dict[str, Any],
    manifest_dir: Path,
    output_root: Path,
    force: bool,
    illustrator_config: dict[str, Any],
    force_illustrator: bool,
    *,
    reuse_legacy_white_preview: bool = False,
) -> dict[str, Any]:
    if product.get("structure_engine") == "v2":
        return preflight_product_v2(
            product,
            manifest_dir,
            output_root,
            force,
            illustrator_config,
            reuse_legacy_white_preview=reuse_legacy_white_preview,
        )
    started = time.perf_counter()
    source = resolve_from(manifest_dir, product["source_ai"])
    template_path = resolve_from(manifest_dir, product["template"])
    if not source.is_file():
        raise PipelineError(f"找不到AI文件：{source}")
    if not template_path.is_file():
        raise PipelineError(f"找不到结构模板：{template_path}")
    with source.open("rb") as source_file:
        signature = source_file.read(4)
    pdf_compatible = signature == b"%PDF"
    use_illustrator = force_illustrator or not pdf_compatible

    template = load_json(template_path)
    code = str(product["code"])
    slug = str(product["slug"])
    project_dir = (output_root / code).resolve()
    assets_dir = project_dir / "assets"
    work_root = output_root / ".work"
    project_dir.mkdir(parents=True, exist_ok=True)
    work_root.mkdir(parents=True, exist_ok=True)

    fingerprint_extra: tuple[Path, ...] = ()
    if use_illustrator:
        if not bool(illustrator_config.get("enabled", True)):
            raise PipelineError(f"AI不是PDF兼容格式且Illustrator兜底已禁用：{source}")
        app_path = Path(
            illustrator_config.get("application", str(DEFAULT_ILLUSTRATOR_APP))
        ).expanduser().resolve()
        if sys.platform == "win32":
            if not app_path.is_file():
                raise PipelineError(f"需要Illustrator兜底，但应用不完整：{app_path}")
            # Do not hash the large Illustrator executable.  The Windows COM
            # bridge and shared JSX are already part of job_fingerprint.
        else:
            info_plist = app_path / "Contents" / "Info.plist"
            if not info_plist.is_file():
                raise PipelineError(f"需要Illustrator兜底，但应用不完整：{app_path}")
            fingerprint_extra = (info_plist,)

    illustrator_result: dict[str, Any] | None = None
    input_mode = "pdf_fast"
    full_pdf_source = source
    print_pdf_source: Path | None = None
    if use_illustrator:
        input_mode = "illustrator_fallback"
        illustrator_result = run_illustrator_fallback(
            source,
            project_dir,
            template,
            illustrator_config,
        )
        full_pdf_source = Path(illustrator_result["full_pdf"])
        print_pdf_source = Path(illustrator_result["print_pdf"])

    reader = PdfReader(str(full_pdf_source))
    if len(reader.pages) != 1:
        raise PipelineError(f"结构模板只接受单页AI，实际页数={len(reader.pages)}：{source}")
    page = reader.pages[0]
    page_size = [float(page.mediabox.width), float(page.mediabox.height)]
    layers = (
        list(illustrator_result.get("layers", []))
        if illustrator_result
        else optional_content_layers(reader)
    )
    knife = pick_knife_layer(layers)
    if knife:
        knife_pdf = project_dir / "knife.pdf"
        try:
            make_layer_pdf(full_pdf_source, knife_pdf, {knife})
            layout = parse_knife_pdf(knife_pdf, knife)
            template = layout_to_template(layout)
            template_path = knife_pdf
            save_json(project_dir / "dieline_layout.json", layout)
        except Exception as err:
            raise PipelineError(f"刀线读不出结构：{err}，文件={source}") from err
    else:
        try:
            template_path, template = pick_template(template_path, page_size, source)
        except PipelineError as err:
            raise PipelineError(
                f"稿里没有刀线或刀版层，也无法匹配已登记刀模。实际画板={page_size}，文件={source}"
            ) from err
    if "印刷" not in layers and "印刷" in template.get("required_layers", []):
        raise PipelineError(f"AI缺少必要图层['印刷']：{source}")
    missing_layers = [name for name in template.get("required_layers", []) if name not in layers]
    if missing_layers and template.get("source") != "dieline":
        raise PipelineError(f"AI缺少必要图层{missing_layers}：{source}")

    fingerprint = job_fingerprint(
        source,
        template_path,
        {
            **product,
            "die_source": template.get("source") or "registry",
            "template_id": template.get("template_id"),
            "family": template.get("family"),
            "dimensions_mm": template.get("dimensions_mm"),
        },
        extra_paths=fingerprint_extra,
    )
    result_path = project_dir / "pipeline_result.json"
    if not force and not force_illustrator and result_path.is_file():
        previous = load_json(result_path)
        outputs = previous.get("outputs", {})
        required = [outputs.get(key) for key in ("blend", "glb", "front_right", "back_left")]
        if previous.get("fingerprint") == fingerprint and all(
            value and Path(value).is_file() for value in required
        ):
            previous["cache_hit"] = True
            previous["preflight_elapsed_s"] = round(time.perf_counter() - started, 4)
            return previous

    with tempfile.TemporaryDirectory(prefix=f"{code}-", dir=work_root) as temp_name:
        temp_dir = Path(temp_name)
        if print_pdf_source is None:
            print_pdf = temp_dir / f"{code}_print_only.pdf"
            make_layer_pdf(source, print_pdf, set(template["print_layers"]))
        else:
            print_pdf = print_pdf_source
        print_png = render_pdf_thumbnail(
            print_pdf,
            temp_dir / "print",
            int(template["raster_width_px"]),
        )
        full_png = render_pdf_thumbnail(
            full_pdf_source,
            temp_dir / "full",
            int(template["raster_width_px"]),
        )
        face_sizes = crop_faces(print_png, full_png, assets_dir, template)

    try:
        v1_render = v1_diagnostic_render(template)
    except RenderContractError as error:
        raise _pipeline_contract_error(error) from error

    resolved = {
        "pipeline_version": PIPELINE_VERSION,
        "fingerprint": fingerprint,
        "cache_hit": False,
        "code": code,
        "slug": slug,
        "display_name": product["display_name"],
        "source_ai": str(source),
        "template_path": str(template_path),
        "template_id": template["template_id"],
        "project_dir": str(project_dir),
        "assets_dir": str(assets_dir),
        "dimensions_mm": template["dimensions_mm"],
        "render": v1_render,
        "glb_tolerance_mm": template.get("glb_tolerance_mm", 0.5),
        "page_size_points": page_size,
        "layers": layers,
        "face_texture_sizes": face_sizes,
        "preflight_elapsed_s": round(time.perf_counter() - started, 4),
        "input_mode": input_mode,
        "illustrator_invoked": bool(illustrator_result),
        "illustrator_version": (
            illustrator_result.get("illustrator_version")
            if illustrator_result
            else None
        ),
        "illustrator_elapsed_s": (
            illustrator_result.get("worker_elapsed_s", 0)
            if illustrator_result
            else 0
        ),
        "normalized_full_pdf": (
            illustrator_result.get("full_pdf")
            if illustrator_result
            else None
        ),
        "normalized_print_pdf": (
            illustrator_result.get("print_pdf")
            if illustrator_result
            else None
        ),
        "assets": {
            face: str(assets_dir / f"panel_{face}.png")
            for face in ("front", "right", "back", "left", "top", "bottom")
        },
        "outputs": {
            "blend": str(project_dir / f"{code}_{slug}_white_studio.blend"),
            "glb": str(project_dir / f"{code}_{slug}.glb"),
            "front_right": str(project_dir / f"{code}_{slug}_front_right_white.png"),
            "back_left": str(project_dir / f"{code}_{slug}_back_left_white.png"),
            "front_right_ground": str(project_dir / f"{code}_{slug}_front_right_ground.png"),
            "back_left_ground": str(project_dir / f"{code}_{slug}_back_left_ground.png"),
            "front_right_set": str(project_dir / f"{code}_{slug}_front_right_set.png"),
            "back_left_set": str(project_dir / f"{code}_{slug}_back_left_set.png"),
        },
    }
    resolved_path = project_dir / "resolved_job.json"
    resolved["resolved_job_path"] = str(resolved_path)
    save_json(resolved_path, resolved)
    return resolved


REVIEW_CARD_MAX_EDGE = 1440


def write_review_card(source: Path, dest: Path, max_edge: int = REVIEW_CARD_MAX_EDGE) -> None:
    """Card-sized PNG for the desk. Full stills stay on disk for 原图."""
    source = Path(source)
    dest = Path(dest)
    with Image.open(source) as opened:
        image = opened.convert("RGBA") if "A" in opened.getbands() else opened.convert("RGB")
        width, height = image.size
        longest = max(width, height, 1)
        if longest > max_edge:
            scale = max_edge / float(longest)
            image = image.resize(
                (max(1, round(width * scale)), max(1, round(height * scale))),
                Image.Resampling.LANCZOS,
            )
        dest.parent.mkdir(parents=True, exist_ok=True)
        handle, temp_name = tempfile.mkstemp(prefix="beian-card.", suffix=".tmp", dir=dest.parent)
        os.close(handle)
        try:
            image.save(temp_name, format="PNG", compress_level=6, optimize=True)
            os.replace(temp_name, dest)
        except Exception:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass
            raise


def write_review_cards(job: dict[str, Any]) -> None:
    project_dir = Path(str(job.get("project_dir") or "")).expanduser().resolve()
    outputs = job.setdefault("outputs", {})
    for src_key, dest_key in (
        ("front_right", "front_right_card"),
        ("back_left", "back_left_card"),
        ("front_right_ground", "front_right_ground_card"),
        ("back_left_ground", "back_left_ground_card"),
        ("front_right_set", "front_right_set_card"),
        ("back_left_set", "back_left_set_card"),
    ):
        raw = outputs.get(src_key)
        if not raw:
            continue
        source = Path(raw)
        if not source.is_file():
            continue
        dest = source.with_name(f"{source.stem}_card.png")
        if not _path_inside_project(dest, project_dir):
            raise PipelineError("核对卡必须落在本单目录内。")
        try:
            write_review_card(source, dest)
        except Exception:
            if src_key.endswith("_ground") or src_key.endswith("_set"):
                continue
            raise
        outputs[dest_key] = str(dest)


def _run_still_process(
    blender_executable: Path, snapshot_path: Path, log_path: Path, code: str,
    capture_deadline: float | None = None,
) -> None:
    command = [
        str(blender_executable),
        "--background",
        "--factory-startup",
        "--python-exit-code", "1",
        "--python",
        str(BLENDER_SCRIPT),
        "--",
        str(snapshot_path),
    ]
    if capture_deadline is None:
        process = subprocess.run(command, capture_output=True, text=True)
        log_path.write_text(process.stdout + "\n" + process.stderr, encoding="utf-8")
    else:
        try:
            captured = run_bounded_blender(command, deadline=capture_deadline)
        except BlenderProcessError as error:
            log_path.write_bytes(error.output)
            raise PipelineError("Blender 超过候选执行预算", cause=error.cause,
                                fix="保留旧成片，查看本轮有界日志并检查渲染资源") from error
        log_path.write_bytes(captured.stdout)
        process = subprocess.CompletedProcess(command, captured.returncode,
                                              captured.stdout.decode("utf-8", errors="replace"), "")
    if process.returncode != 0:
        raise PipelineError(f"Blender任务失败：{code}，日志={log_path}")
    # EEVEE can return zero while dropping shadow pages. Never publish that
    # output as successful; retain the complete log for resource diagnosis.
    if re.search(r"shadow\s+buffer\s+full|阴影缓冲(?:区)?(?:已)?满", process.stdout + "\n" + process.stderr, re.IGNORECASE):
        raise PipelineError(f"render_shadow_pool_exhausted: 阴影资源不足，请检查渲染预算；日志={log_path}")


def run_blender_job(
    job: dict[str, Any],
    blender_executable: Path,
    *,
    asset_project_dir: Path | str | None = None,
    snapshot_studio_adjustment: Mapping[str, Any] | None = None,
    verified_nonce_holder: list[str] | None = None,
    capture_deadline: float | None = None,
) -> dict[str, Any]:
    if job.get("cache_hit"):
        return job
    snapshot_dir: Path | None = None
    try:
        if job.get("structure_engine") == "v2" or job.get("render_spec") is not None:
            disk_path = Path(str(job.get("resolved_job_path") or ""))
            if not disk_path.is_file():
                raise PipelineError("作业合同文件缺失，拒绝启动 Blender。")
            try:
                disk_job = load_json(disk_path)
                blender_execution_plan(
                    disk_job,
                    job,
                    resolved_job_path=disk_path,
                    asset_project_dir=asset_project_dir,
                )
            except RenderContractError as error:
                raise _pipeline_contract_error(error) from error
        snapshot_dir = Path(tempfile.mkdtemp(prefix="beian-blender-snap."))
        snapshot_path = snapshot_dir / "resolved_job.json"
        snapshot_payload = deepcopy(job)
        # Bind this subprocess to a nonce Blender must echo. A pre-existing
        # blender_result.json cannot satisfy the current round. V1 diagnostic
        # jobs use the same private snapshot; they are not a product path.
        snapshot_payload["execution_nonce"] = uuid.uuid4().hex
        apply_private_snapshot_studio_adjustment(
            snapshot_payload, snapshot_studio_adjustment
        )
        save_json(snapshot_path, snapshot_payload)
        started = time.perf_counter()
        project_dir = Path(job["project_dir"])
        log_path = project_dir / "blender.log"
        _run_still_process(blender_executable, snapshot_path, log_path, job["code"], capture_deadline)
        # 静帧保持 RGBA 产品层。白底由打样单合成；PPT/PDF 导出时再铺白。
        if bool(job.get("render", {}).get("exact_white_background", True)):
            for key in ("front_right", "back_left"):
                output = Path(job["outputs"][key])
                if not output.is_file():
                    raise PipelineError(f"Blender未生成白底图：{output}")
        blender_result_path = project_dir / "blender_result.json"
        if not blender_result_path.is_file():
            raise PipelineError(f"Blender未生成结果清单：{blender_result_path}")
        blender_result = load_json(blender_result_path)
        try:
            measurements = apply_blender_result(
                blender_result, snapshot_job=snapshot_payload
            )
        except RenderContractError as error:
            raise _pipeline_contract_error(error) from error
        job.update(measurements)
        write_review_cards(job)
        job["blender_process_elapsed_s"] = round(time.perf_counter() - started, 4)
        if verified_nonce_holder is not None:
            nonce = snapshot_payload.get("execution_nonce")
            if not isinstance(nonce, str) or not nonce.strip():
                raise PipelineError("本轮执行 nonce 未验证。")
            # This round's snapshot nonce, after apply_blender_result matched it.
            # Do not copy blender_result.json or persist it onto the job.
            verified_nonce_holder.clear()
            verified_nonce_holder.append(nonce)
        return job
    finally:
        if snapshot_dir is not None:
            shutil.rmtree(snapshot_dir, ignore_errors=True)


def run_blender_candidate(
    job: dict[str, Any],
    blender_executable: Path,
    *,
    asset_project_dir: Path | str,
    studio_adjustment: Mapping[str, Any] | None = None,
    verified_nonce_holder: list[str] | None = None,
    capture_deadline: float | None = None,
) -> dict[str, Any]:
    """Execute a candidate job through ``run_blender_job`` without source writeback."""

    return run_blender_job(
        job,
        blender_executable,
        asset_project_dir=asset_project_dir,
        snapshot_studio_adjustment=studio_adjustment,
        verified_nonce_holder=verified_nonce_holder,
        capture_deadline=capture_deadline,
    )


def resolve_node_bin() -> Path | None:
    raw = (os.environ.get("RUNTIME_NODE") or "").strip()
    if raw:
        hinted = Path(raw).expanduser()
        if hinted.is_file():
            return hinted.resolve()
    found = shutil.which("node") or shutil.which("node.exe")
    if found:
        hit = Path(found)
        if hit.is_file():
            return hit.resolve()
    for extra in WINDOWS_NODE_CANDIDATES:
        if extra.is_file():
            return extra.resolve()
    return None


def _env_dir(env_key: str, default: Path) -> Path | None:
    raw = (os.environ.get(env_key) or "").strip() or str(default).strip()
    if not raw or raw in (".",):
        return None
    path = Path(raw).expanduser()
    return path if path.exists() else None


def _usable_node_modules(path: Path) -> bool:
    if not path.is_dir():
        return False
    try:
        next(path.iterdir())
    except StopIteration:
        return False
    return True


def presentation_runtime() -> dict[str, str] | None:
    node = resolve_node_bin()
    if node is None:
        return None
    modules = _env_dir("RUNTIME_NODE_MODULES", DEFAULT_NODE_MODULES)
    bin_dir = _env_dir("RUNTIME_BIN_DIR", DEFAULT_RUNTIME_BIN)
    ppt_modules = ROOT / "ppt" / "node_modules"
    if modules is None and not _usable_node_modules(ppt_modules):
        return None
    if modules is not None and not ppt_modules.exists():
        ppt_modules.symlink_to(modules.resolve(), target_is_directory=True)
    return {
        "RUNTIME_NODE": str(node),
        "RUNTIME_NODE_MODULES": str(modules.resolve()) if modules is not None else "",
        "RUNTIME_BIN_DIR": str(bin_dir.resolve()) if bin_dir is not None else "",
    }


def mark_presentation_operation(count: int, runtime: dict[str, str]) -> None:
    marker = DEFAULT_PRESENTATION_SKILL / "container_tools" / "mark_artifact_operation_started.mjs"
    env = os.environ.copy()
    env.update(runtime)
    env.update(
        {
            "SKILL_DIR": str(DEFAULT_PRESENTATION_SKILL),
            "TMP_DIR": str(ROOT / ".runtime"),
            "FINAL_PPTX": "multiple",
        }
    )
    command = [
        runtime["RUNTIME_NODE"],
        str(marker),
        "--operation-kind",
        "create",
        "--expected-output-count",
        str(count),
        "--output-format",
        "pptx",
    ]
    process = subprocess.run(command, capture_output=True, text=True, env=env)
    if process.returncode != 0:
        raise PipelineError(f"PPT生成标记失败：{process.stdout}\n{process.stderr}")


def run_ppt_job(job: dict[str, Any], runtime: dict[str, str]) -> dict[str, Any]:
    started = time.perf_counter()
    project_dir = Path(job["project_dir"])
    pptx_path = project_dir / f"{job['code']}_{job['slug']}_3D包装展示.pptx"
    ppt_input = dict(job)
    ppt_input["pptx_path"] = str(pptx_path)
    ppt_input["qa_dir"] = str(project_dir / "ppt_qa")
    ppt_input_path = project_dir / "ppt_input.json"
    save_json(ppt_input_path, ppt_input)
    env = os.environ.copy()
    env.update(runtime)
    command = [runtime["RUNTIME_NODE"], str(PPT_SCRIPT), str(ppt_input_path)]
    process = subprocess.run(command, capture_output=True, text=True, env=env)
    (project_dir / "ppt.log").write_text(
        process.stdout + "\n" + process.stderr,
        encoding="utf-8",
    )
    if process.returncode != 0 or not pptx_path.is_file():
        raise PipelineError(f"PPT任务失败：{job['code']}，日志={project_dir / 'ppt.log'}")
    job.setdefault("outputs", {})["pptx"] = str(pptx_path)
    job["ppt_elapsed_s"] = round(time.perf_counter() - started, 4)
    return job


def _sheet_text(page: Any, origin: tuple[float, float], txt: str, size: float, color: tuple[float, float, float]) -> None:
    try:
        page.insert_text(origin, txt, fontsize=size, fontname="china-s", color=color)
    except Exception:
        try:
            page.insert_text(origin, txt, fontsize=size, fontname="helv", color=color)
        except Exception:
            page.insert_text(origin, txt.encode("ascii", "replace").decode(), fontsize=size, color=color)


def _contain_rect(
    slot: tuple[float, float, float, float], img_w: int, img_h: int
) -> tuple[float, float, float, float]:
    sl, st, sr, sb = slot
    sw, sh = sr - sl, sb - st
    if img_w <= 0 or img_h <= 0 or sw <= 0 or sh <= 0:
        return slot
    scale = min(sw / float(img_w), sh / float(img_h))
    dw, dh = img_w * scale, img_h * scale
    x = sl + (sw - dw) / 2.0
    y = st + (sh - dh) / 2.0
    return (x, y, x + dw, y + dh)


def _fit_white_rgb(path: Path, box_w: int, box_h: int):
    with Image.open(path) as src:
        if src.mode in ("RGBA", "LA"):
            im = src.convert("RGBA")
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.getchannel("A"))
            im = bg
        else:
            im = src.convert("RGB")
        im.thumbnail((box_w, box_h), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (box_w, box_h), (255, 255, 255))
        canvas.paste(im, ((box_w - im.width) // 2, (box_h - im.height) // 2))
        return canvas


def _write_sheet_pdf_pillow(dest: Path, front: str, back: str | None) -> None:
    page = Image.new("RGB", (1280, 720), (255, 255, 255))
    page.paste(_fit_white_rgb(Path(front), 590, 620), (36, 68))
    if back and Path(back).is_file():
        page.paste(_fit_white_rgb(Path(back), 590, 620), (654, 68))
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".pdf.part")
    page.save(tmp, "PDF", resolution=150.0)
    tmp.replace(dest)


def write_sheet_pdf(job: dict[str, Any]) -> None:
    """两张白底合成一页 PDF。pymupdf 先（对照同一 .venv），写不出再用 Pillow。不新装包。"""
    outputs = job.setdefault("outputs", {})
    front = outputs.get("front_right")
    back = outputs.get("back_left")
    if not front or not Path(front).is_file():
        return
    dest = Path(job["project_dir"]) / f"{job.get('code') or 'pack'}_white_sheet.pdf"
    try:
        import pymupdf

        doc = pymupdf.open()
        try:
            page = doc.new_page(width=1280, height=720)
            page.draw_rect(page.rect, color=None, fill=(1, 1, 1))
            title = str(job.get("display_name") or job.get("code") or "打样单")
            _sheet_text(page, (36, 32), title[:80], 16, (0.11, 0.10, 0.12))
            _sheet_text(page, (36, 52), "正面 + 侧面", 11, (0.35, 0.35, 0.4))
            _sheet_text(page, (654, 52), "反面 + 侧面", 11, (0.35, 0.35, 0.4))
            try:
                with Image.open(front) as im:
                    fw, fh = im.size
                front_rect = pymupdf.Rect(*_contain_rect((36, 68, 626, 688), fw, fh))
            except Exception:
                front_rect = pymupdf.Rect(36, 68, 626, 688)
            page.insert_image(front_rect, stream=png_bytes_over_white(front), keep_proportion=True)
            if back and Path(back).is_file():
                try:
                    with Image.open(back) as im:
                        bw, bh = im.size
                    back_rect = pymupdf.Rect(*_contain_rect((654, 68, 1244, 688), bw, bh))
                except Exception:
                    back_rect = pymupdf.Rect(654, 68, 1244, 688)
                page.insert_image(back_rect, stream=png_bytes_over_white(back), keep_proportion=True)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".pdf.part")
            doc.save(str(tmp))
            tmp.replace(dest)
        finally:
            doc.close()
    except Exception as err:
        if dest.is_file() and dest.stat().st_size > 0:
            print(f"打样单 PDF pymupdf 告警已落盘：{err}", file=sys.stderr)
        else:
            print(f"打样单 PDF pymupdf 失败，改用 Pillow：{err}", file=sys.stderr)
            _write_sheet_pdf_pillow(dest, str(front), str(back) if back else None)
    if dest.is_file() and dest.stat().st_size > 0:
        outputs["sheet_pdf"] = str(dest)


def _xml_text(value: str) -> str:
    return (
        str(value)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def write_white_pptx(front: Path, back: Path, dest: Path, title: str = "") -> Path:
    """Two white PNGs → one OOXML pptx. No Node, no env, no ppt/node_modules."""
    front = Path(front)
    back = Path(back)
    if not front.is_file() or not back.is_file():
        raise PipelineError("缺白底图，PPT 写不出")
    def png_magic(path: Path) -> bool:
        with path.open("rb") as handle:
            return handle.read(8) == b"\x89PNG\r\n\x1a\n"

    if not png_magic(front) or not png_magic(back):
        raise PipelineError("白底不是 PNG，PPT 写不出")
    front_bytes = png_bytes_over_white(front)
    back_bytes = png_bytes_over_white(back)
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    heading = _xml_text((title or dest.stem)[:80])
    emu = 9525
    slide_w, slide_h = 1280 * emu, 720 * emu
    # 16:9 一页两张：正面+侧面、反面+侧面
    parts: dict[str, bytes] = {
        "[Content_Types].xml": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>
""".encode("utf-8"),
        "_rels/.rels": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>
""".encode("utf-8"),
        "ppt/presentation.xml": f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
<p:sldSz cx="{slide_w}" cy="{slide_h}"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>
""".encode("utf-8"),
        "ppt/_rels/presentation.xml.rels": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
</Relationships>
""".encode("utf-8"),
        "ppt/slides/_rels/slide1.xml.rels": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/>
</Relationships>
""".encode("utf-8"),
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>
""".encode("utf-8"),
        "ppt/slideMasters/_rels/slideMaster1.xml.rels": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>
""".encode("utf-8"),
        "ppt/theme/theme1.xml": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office">
<a:themeElements>
<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1C1A1F"/></a:dk2><a:lt2><a:srgbClr val="F8F5FA"/></a:lt2><a:accent1><a:srgbClr val="805898"/></a:accent1><a:accent2><a:srgbClr val="C9A3D6"/></a:accent2><a:accent3><a:srgbClr val="389E0D"/></a:accent3><a:accent4><a:srgbClr val="D48806"/></a:accent4><a:accent5><a:srgbClr val="F5222D"/></a:accent5><a:accent6><a:srgbClr val="3370FF"/></a:accent6><a:hlink><a:srgbClr val="805898"/></a:hlink><a:folHlink><a:srgbClr val="805898"/></a:folHlink></a:clrScheme>
<a:fontScheme name="Office"><a:majorFont><a:latin typeface="PingFang SC"/><a:ea typeface="PingFang SC"/><a:cs typeface="PingFang SC"/></a:majorFont><a:minorFont><a:latin typeface="PingFang SC"/><a:ea typeface="PingFang SC"/><a:cs typeface="PingFang SC"/></a:minorFont></a:fontScheme>
<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
</a:themeElements>
</a:theme>
""".encode("utf-8"),
        "ppt/slideMasters/slideMaster1.xml": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>
""".encode("utf-8"),
        "ppt/slideLayouts/slideLayout1.xml": """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>
""".encode("utf-8"),
    }

    def pic(rid: str, name: str, pid: int, x: int, y: int, w: int, h: int) -> str:
        return f"""<p:pic>
<p:nvPicPr><p:cNvPr id="{pid}" name="{name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
<p:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
<p:spPr><a:xfrm><a:off x="{x * emu}" y="{y * emu}"/><a:ext cx="{w * emu}" cy="{h * emu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
</p:pic>"""

    def box(pid: int, name: str, text: str, x: int, y: int, w: int, h: int, size: int) -> str:
        return f"""<p:sp>
<p:nvSpPr><p:cNvPr id="{pid}" name="{name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="{x * emu}" y="{y * emu}"/><a:ext cx="{w * emu}" cy="{h * emu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
<p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="zh-CN" sz="{size * 100}"/><a:t>{text}</a:t></a:r></a:p></p:txBody>
</p:sp>"""

    parts["ppt/slides/slide1.xml"] = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
{box(2, "title", heading, 36, 20, 1208, 36, 18)}
{box(3, "front-caption", "正面 + 侧面", 36, 56, 590, 24, 12)}
{box(4, "back-caption", "反面 + 侧面", 654, 56, 590, 24, 12)}
{pic("rId2", "front-right-render", 5, 36, 88, 590, 580)}
{pic("rId3", "back-left-render", 6, 654, 88, 590, 580)}
</p:spTree></p:cSld>
</p:sld>
""".encode("utf-8")

    tmp = dest.with_suffix(".pptx.part")
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in parts.items():
            zf.writestr(name, data)
        zf.writestr("ppt/media/image1.png", front_bytes)
        zf.writestr("ppt/media/image2.png", back_bytes)
    tmp.replace(dest)
    return dest


def write_white_pptx_for_job(job: dict[str, Any]) -> None:
    outputs = job.setdefault("outputs", {})
    front = outputs.get("front_right")
    back = outputs.get("back_left")
    if not front or not back:
        raise PipelineError("缺白底图，PPT 写不出")
    dest = Path(job["project_dir"]) / f"{job.get('code') or 'pack'}_{job.get('slug') or 'pack'}_3D包装展示.pptx"
    write_white_pptx(
        Path(front),
        Path(back),
        dest,
        title=str(job.get("display_name") or job.get("code") or "打样单"),
    )
    outputs["pptx"] = str(dest)


def atomic_replace_file(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(prefix=dest.name + ".", suffix=".tmp", dir=str(dest.parent))
    os.close(handle)
    temp_path = Path(temp_name)
    try:
        shutil.copyfile(src, temp_path)
        os.replace(temp_path, dest)
    except Exception:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass
        raise


def _stream_copy_file(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)


def _restore_file_from_backup(backup: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(
        prefix=dest.name + ".", suffix=".tmp", dir=str(dest.parent)
    )
    os.close(handle)
    temp_path = Path(temp_name)
    try:
        shutil.copyfile(backup, temp_path)
        os.replace(temp_path, dest)
    except Exception:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass
        raise


def load_blender_only_jobs(
    products: list[dict[str, Any]],
    _manifest_dir: Path,
    output_root: Path,
) -> list[dict[str, Any]]:
    jobs: list[dict[str, Any]] = []
    for product in products:
        code = str(product["code"])
        project_dir = (output_root / code).resolve()
        resolved_path = project_dir / "resolved_job.json"
        if not resolved_path.is_file():
            raise PipelineError("这单没有已出图棚，不能只重渲 Blender。")
        job = load_json(resolved_path)
        try:
            plan = render_plan_for_resolved_job(job)
            _apply_render_plan(job, plan)
            job["project_dir"] = str(project_dir)
            job["resolved_job_path"] = str(resolved_path)
            validate_job_output_contract(job, project_dir=project_dir)
            validate_job_asset_contract(job, project_dir=project_dir)
        except RenderContractError as error:
            raise _pipeline_contract_error(error) from error
        job["cache_hit"] = False
        jobs.append(job)
    if not jobs:
        raise PipelineError("任务清单没有products")
    return jobs


def run_blender_relight(job: dict[str, Any], blender_executable: Path) -> dict[str, Any]:
    original_job = deepcopy(job)
    original_outputs = dict(job.get("outputs") or {})
    original_resolved = Path(job["resolved_job_path"])
    original_project = Path(str(job["project_dir"])).expanduser().resolve()
    try:
        validate_job_output_contract(job, project_dir=original_project)
        validate_job_asset_contract(job, project_dir=original_project)
    except RenderContractError as error:
        raise _pipeline_contract_error(error) from error

    with tempfile.TemporaryDirectory(prefix="beian-relight.") as tmp:
        tmp_path = Path(tmp)
        remapped = deepcopy(job)
        remapped["outputs"] = {
            key: str(tmp_path / Path(str(path)).name)
            for key, path in original_outputs.items()
        }
        remapped["project_dir"] = str(tmp_path)
        remapped_path = tmp_path / "resolved_job.json"
        remapped["resolved_job_path"] = str(remapped_path)
        remapped["cache_hit"] = False
        save_json(remapped_path, remapped)
        rendered = run_blender_job(
            remapped,
            blender_executable,
            asset_project_dir=original_project,
        )
        execution_outputs = dict(remapped.get("outputs") or {})
        required = ["front_right", "back_left"]
        for key in required:
            src = Path(str(execution_outputs.get(key) or ""))
            if not src.is_file():
                raise PipelineError("重渲棚没有写成片，保留原图。")
        dest_dir = Path(str(original_outputs["front_right"])).parent
        replacements: list[tuple[str, Path, Path]] = []
        for key, src_value in execution_outputs.items():
            src = Path(str(src_value))
            if not src.is_file():
                continue
            dest = (
                Path(str(original_outputs[key]))
                if key in original_outputs
                else dest_dir / src.name
            )
            replacements.append((str(key), src, dest))
        backup_root = Path(tempfile.mkdtemp(prefix="beian-relight-backup."))
        try:
            existence: dict[str, bool] = {}
            backups: dict[str, Path] = {}
            for index, (_key, _src, dest) in enumerate(replacements):
                dest_key = str(dest)
                existed = False
                try:
                    existed = dest.is_file() and not dest.is_symlink()
                except OSError:
                    existed = False
                existence[dest_key] = existed
                if existed:
                    backup = backup_root / f"{index}.bak"
                    _stream_copy_file(dest, backup)
                    backups[dest_key] = backup
            resolved_existed = original_resolved.is_file()
            resolved_backup = None
            if resolved_existed:
                resolved_backup = backup_root / "resolved_job.json.bak"
                _stream_copy_file(original_resolved, resolved_backup)
            try:
                for index, (key, src, dest) in enumerate(replacements):
                    relight_commit_failpoint("replace_output", index=index, key=key)
                    atomic_replace_file(src, dest)
                    original_outputs[key] = str(dest)
                try:
                    plan = persistable_plan_from_bound_job(rendered)
                except RenderContractError as error:
                    raise _pipeline_contract_error(error) from error
                _apply_render_plan(job, plan)
                job["outputs"] = original_outputs
                relight_commit_failpoint("write_resolved_job")
                save_json(original_resolved, job)
            except Exception:
                for dest_key, existed in existence.items():
                    dest = Path(dest_key)
                    if existed:
                        _restore_file_from_backup(backups[dest_key], dest)
                    else:
                        try:
                            if dest.is_symlink() or dest.is_file():
                                dest.unlink()
                        except OSError:
                            pass
                if resolved_existed and resolved_backup is not None:
                    _restore_file_from_backup(resolved_backup, original_resolved)
                job.clear()
                job.update(original_job)
                raise
        finally:
            shutil.rmtree(backup_root, ignore_errors=True)
        return job


def all_output_files_exist(job: dict[str, Any], generate_ppt: bool) -> bool:
    outputs = job.get("outputs", {})
    if job.get("flat_pouch_faces"):
        assets = job["assets"]
        return len(assets) == job["flat_pouch_faces"] and all(Path(path).is_file() for path in assets.values())
    keys = ["blend", "glb", "front_right", "back_left"]
    _ = generate_ppt  # PPT 尽力写；缺 pptx 不把整单打红。
    return all(outputs.get(key) and Path(outputs[key]).is_file() for key in keys)


def _claim_white_preview(attempt: Path) -> None:
    staged = attempt / f".worker-claim-{uuid.uuid4().hex}.json"
    try:
        save_json(staged, {"status": "running", "pid": os.getpid()})
        os.link(staged, attempt / "worker-claim.json")
    except FileExistsError as error:
        raise PipelineError("本次白底任务已被回收或领取。") from error
    finally:
        staged.unlink(missing_ok=True)


def run_white_preview(request_path: Path) -> dict[str, Any]:
    request = load_json(request_path)
    attempt = request_path.parent
    root = attempt.parent
    if not re.fullmatch(r"\.white-preview-[a-f0-9]{32}", attempt.name):
        raise PipelineError("白底任务目录无效。")
    _claim_white_preview(attempt)
    if not re.fullmatch(r"[a-f0-9]{64}", str(request.get("candidate_id"))):
        raise PipelineError("白底候选无效。")
    inputs = [Path(str(request.get(key, ""))).resolve() for key in ("source", "resolution", "artwork")]
    if any(not path.is_file() or not path.is_relative_to(root) for path in inputs):
        raise PipelineError("白底任务缺少当前稿件文件。")
    source, resolution_path, artwork = inputs
    resolution = load_json(resolution_path)
    candidate = resolution.get("white_preview")
    if not isinstance(candidate, dict):
        raise PipelineError("这单没有可用的白底候选。")
    facts = {key: value for key, value in candidate.items() if key != "id"}
    binding = {
        "schema": WHITE_PREVIEW_SCHEMA,
        "candidate_id": request["candidate_id"],
        "front_face_id": request["front_face_id"],
    }
    if (
        resolution.get("status") != "unsupported"
        or resolution.get("code") != "structure_snap_lock_fold_order_required"
        or candidate.get("schema") != WHITE_PREVIEW_SCHEMA
        or candidate.get("id") != binding["candidate_id"]
        or white_preview_candidate_id(facts) != binding["candidate_id"]
        or resolution.get("structure", {}).get("source", {}).get("sha256") != file_sha256(source)
        or candidate.get("source_sha256") != resolution["structure"]["source"]["sha256"]
        or candidate.get("structure_hash") != resolution["structure"].get("structure_hash")
        or candidate.get("artwork_sha256") != file_sha256(artwork)
    ):
        raise PipelineError("白底候选或稿件已变化，请刷新后重试。")
    mapping = candidate["choices"].get(binding["front_face_id"])
    if not isinstance(mapping, dict):
        raise PipelineError("请选择当前白底候选中的正面。")
    plan = white_preview_render_plan(mapping["dimensions_mm"], binding["candidate_id"], request["profile_id"])
    blender = request.get("blender_executable") or os.environ.get("BLENDER_EXECUTABLE") or shutil.which("blender")
    blender_executable = Path(blender or "blender")
    if not blender_executable.is_file():
        raise PipelineError("找不到 Blender，无法生成白底图。")
    sampling = plan["sampling"]
    asset_dir = attempt / "assets"
    sizes = render_white_preview_faces(
        artwork, mapping, asset_dir,
        raster_width_px=int(sampling["legacy_raster_width_px"]),
        minimum_face_pixels_per_mm=float(sampling["minimum_face_pixels_per_mm"]),
        max_raster_pixels=int(sampling["maximum_face_pixels"]),
        sampling_strategy=sampling["strategy"],
        face_target_pixels_per_mm=plan.get("preferred_face_pixels_per_mm", sampling["per_face_target_pixels_per_mm"]),
        projection=plan.get("projection"),
    )
    outputs = {
        "front_right": str(attempt / "front_right_white.png"),
        "back_left": str(attempt / "back_left_white.png"),
    }
    job = {
        "white_preview": binding,
        "execution_nonce": uuid.uuid4().hex,
        "code": root.name,
        "source_ai": str(source),
        "project_dir": str(attempt),
        "dimensions_mm": mapping["dimensions_mm"],
        "assets": {role: str(asset_dir / f"panel_{role}.png") for role in sizes},
        "outputs": outputs,
    }
    _apply_render_plan(job, plan)
    receipt_path = attempt / "white_preview_result.json"
    snapshot_path = attempt / "blender_input.json"
    save_json(snapshot_path, job)
    try:
        _run_still_process(blender_executable, snapshot_path, attempt / "blender.log", job["code"])
        if load_json(receipt_path) != {"white_preview": binding, "execution_nonce": job["execution_nonce"]}:
            raise PipelineError("白底图与本次任务不符。")
        for value in outputs.values():
            with Image.open(value) as image:
                if image.format != "PNG" or image.mode != "RGBA" or image.size != (3000, 3600):
                    raise PipelineError("白底图格式或尺寸无效。")
                image.verify()
    finally:
        snapshot_path.unlink(missing_ok=True)
        receipt_path.unlink(missing_ok=True)
        shutil.rmtree(asset_dir, ignore_errors=True)
    return {"white_preview": binding, "outputs": outputs}


def main() -> int:
    parser = argparse.ArgumentParser(description="AI包装稿并行3D/PPT生产流水线")
    parser.add_argument("manifest", type=Path, help="任务清单JSON")
    parser.add_argument("--workers", type=int, default=None, help="Blender并行Worker数量")
    parser.add_argument("--force", action="store_true", help="忽略缓存重新生成")
    parser.add_argument(
        "--force-illustrator",
        action="store_true",
        help="诊断用：即使AI包含PDF数据也强制走Illustrator标准化",
    )
    parser.add_argument("--no-ppt", action="store_true", help="跳过PPT生成")
    parser.add_argument(
        "--preflight-only",
        action="store_true",
        help="只做结构、贴图和作业预检，不启动 Blender/PPT",
    )
    parser.add_argument(
        "--blender-only",
        action="store_true",
        help="跳过 Illustrator，用已有 resolved 和贴图重渲棚",
    )
    parser.add_argument("--white-preview", action="store_true", help="只生产经核对的白底正背图")
    parser.add_argument("--reuse-legacy-white-preview", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.white_preview:
        request_path = args.manifest.expanduser().resolve()
        result = run_white_preview(request_path)
        print(json.dumps(result, ensure_ascii=False))
        return 0

    pipeline_started = time.perf_counter()
    manifest_path = args.manifest.expanduser().resolve()
    manifest = load_json(manifest_path)
    manifest_dir = manifest_path.parent
    output_root = resolve_from(manifest_dir, manifest["output_root"])
    output_root.mkdir(parents=True, exist_ok=True)
    products = manifest.get("products", [])
    if not products:
        raise PipelineError("任务清单没有products")
    codes = [str(product["code"]) for product in products]
    if len(codes) != len(set(codes)):
        raise PipelineError("任务清单中的产品code不能重复")

    workers = max(1, int(args.workers or manifest.get("workers", 2)))
    workers = min(workers, len(products))
    blender_path = manifest.get("blender_executable") or os.environ.get("BLENDER_EXECUTABLE") or shutil.which("blender")
    blender_executable = resolve_from(manifest_dir, blender_path or "blender")
    generate_ppt = bool(manifest.get("generate_ppt", True)) and not args.no_ppt
    illustrator_config = manifest.get("illustrator", {"enabled": True})
    if args.blender_only and args.preflight_only:
        raise PipelineError("不能同时 --blender-only 和 --preflight-only")
    if args.blender_only:
        if not blender_executable.is_file():
            raise PipelineError(f"找不到Blender：{blender_executable}")
        emit_stage("blender")
        jobs = load_blender_only_jobs(products, manifest_dir, output_root)
        for job in jobs:
            run_blender_relight(job, blender_executable)
        pipeline_elapsed = round(time.perf_counter() - pipeline_started, 4)
        report = {
            "pipeline_version": PIPELINE_VERSION,
            "mode": "blender_only",
            "manifest": str(manifest_path),
            "products": jobs,
            "elapsed_s": pipeline_elapsed,
            "success": True,
        }
        save_json(output_root / "pipeline_report.json", report)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    if args.preflight_only:
        emit_stage("structure")
    else:
        emit_stage("render_pdf")
    jobs = [
        preflight_product(
            product,
            manifest_dir,
            output_root,
            args.force,
            illustrator_config,
            args.force_illustrator,
            reuse_legacy_white_preview=args.reuse_legacy_white_preview and args.preflight_only and len(products) == 1,
        )
        for product in products
    ]

    if args.preflight_only:
        elapsed = round(time.perf_counter() - pipeline_started, 4)
        prepared_manifest = deepcopy(manifest)
        prepared_products: list[dict[str, Any]] = []
        for product, job in zip(products, jobs):
            prepared = dict(product)
            if job.get("structure_engine") == "v2":
                prepared.pop(STRUCTURE_SOURCE_RESCAN_FIELD, None)
                prepared["structure_sidecar"] = job["normalized_structure_sidecar"]
                prepared["artwork_pdf"] = job["normalized_print_pdf"]
            prepared_products.append(prepared)
        prepared_manifest["products"] = prepared_products
        prepared_path = output_root / "prepared_manifest.json"
        save_json(prepared_path, prepared_manifest)
        report = {
            "pipeline_version": PIPELINE_VERSION,
            "mode": "preflight",
            "manifest": str(manifest_path),
            "products": jobs,
            "prepared_manifest": str(prepared_path),
            "elapsed_s": elapsed,
            "success": True,
        }
        save_json(output_root / "preflight_report.json", report)
        print(json.dumps(report, ensure_ascii=False, separators=(",", ":")))
        return 0

    blender_jobs = [job for job in jobs if not job.get("cache_hit") and not job.get("flat_pouch_faces")]
    if blender_jobs:
        if not blender_executable.is_file():
            raise PipelineError(f"找不到Blender：{blender_executable}")
        emit_stage("blender")
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                pool.submit(run_blender_job, job, blender_executable): job["code"]
                for job in blender_jobs
            }
            completed = []
            for future in concurrent.futures.as_completed(futures):
                completed.append(future.result())
        completed_by_code = {job["code"]: job for job in completed}
        jobs = [completed_by_code.get(job["code"], job) for job in jobs]

    studio_jobs = [job for job in jobs if not job.get("flat_pouch_faces")]
    for job in studio_jobs:
        try:
            write_sheet_pdf(job)
        except Exception as err:
            print(f"打样单 PDF 跳过：{err}", file=sys.stderr)
            job["sheet_skip"] = str(err)

    if generate_ppt and studio_jobs:
        emit_stage("export")
        for job in studio_jobs:
            try:
                write_white_pptx_for_job(job)
            except Exception as err:
                print(f"PPT 跳过：{err}", file=sys.stderr)
                job["ppt_skip"] = str(err)
        ppt_jobs = [job for job in studio_jobs if not (job.get("outputs") or {}).get("pptx")]
        runtime = presentation_runtime() if ppt_jobs else None
        if runtime is not None:
            try:
                mark_presentation_operation(len(ppt_jobs), runtime)
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                    futures = {pool.submit(run_ppt_job, job, runtime): job["code"] for job in ppt_jobs}
                    completed_ppt = [future.result() for future in concurrent.futures.as_completed(futures)]
                completed_by_code = {job["code"]: job for job in completed_ppt}
                jobs = [completed_by_code.get(job["code"], job) for job in jobs]
            except Exception as err:
                print(f"PPT 跳过：{err}", file=sys.stderr)

    pipeline_elapsed = round(time.perf_counter() - pipeline_started, 4)
    for job in jobs:
        job["cache_hit"] = bool(job.get("cache_hit", False))
        save_json(Path(job["project_dir"]) / "pipeline_result.json", job)

    success = all(all_output_files_exist(job, generate_ppt) for job in jobs)
    report = {
        "pipeline_version": PIPELINE_VERSION,
        "manifest": str(manifest_path),
        "workers": workers,
        "generate_ppt": generate_ppt,
        "illustrator_enabled": bool(illustrator_config.get("enabled", True)),
        "force_illustrator": args.force_illustrator,
        "products": jobs,
        "elapsed_s": pipeline_elapsed,
        "sla_seconds": 600,
        "sla_pass": pipeline_elapsed <= 600 and success,
        "success": success,
    }
    report_path = output_root / "pipeline_report.json"
    save_json(report_path, report)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if success else 1


def _err_json(msg: object) -> None:
    if isinstance(msg, PipelineError):
        payload = msg.as_dict()
    else:
        text = str(msg).strip()[:80] or "打样中断"
        payload = {"ok": False, "error": text}
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), file=sys.stderr)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except PipelineHold as hold:
        print(json.dumps(hold.as_dict(), ensure_ascii=False, separators=(",", ":")), file=sys.stderr)
        raise SystemExit(3)
    except PipelineError as error:
        _err_json(error)
        raise SystemExit(2)
    except Exception as error:
        _err_json(error)
        raise SystemExit(2)
