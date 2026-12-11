from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Mapping

from .artwork import ArtworkMappingError, validate_proposal_artwork
from .confirmation import CAP_OUTWARD_DIRECTIONS, _direction_matches, _linear_vector, _rotated_transform
from .dimensions import STROKE_PROPOSAL_GEOMETRY, fit_closure_dimensions
from .factory_layers import is_process_plate_layer_name, unique_print_fallback_layer_name


SCHEMA = "packaging-white-preview/1"
ROLES = ("front", "right", "back", "left", "top")
_RELIEF_ONLY_PLATES = {"击凹", "激凹"}


def candidate_id(facts: Mapping[str, Any]) -> str:
    payload = json.dumps(facts, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def _center(face: Mapping[str, Any]) -> tuple[float, float]:
    points = face["points"]
    return tuple(sum(axis) / len(points) for axis in zip(*points))


def _bounds(face: Mapping[str, Any], transform: list[float]) -> tuple[float, float, float, float]:
    mapped = [_linear_vector(transform, tuple(point)) for point in face["points"]]
    x, y = zip(*mapped)
    return min(x) + transform[4], min(y) + transform[5], max(x) + transform[4], max(y) + transform[5]


def _turns(face: Mapping[str, Any]):
    base = face["transform"]
    x0, y0, x1, y1 = _bounds(face, base)
    for turn in range(4):
        yield _rotated_transform(base, x1 - x0, y1 - y0, turn)


def _side_transform_with_cap_up(face: Mapping[str, Any], outward: tuple[float, float]) -> list[float]:
    transform, = [transform for transform in _turns(face)
                  if _direction_matches(_linear_vector(transform, outward), (0, -1))]
    return transform


def _layer(
    face: Mapping[str, Any], transform: list[float], size: tuple[float, float],
    outward: tuple[int, int] = (0, 0),
) -> dict[str, Any]:
    x0, y0, x1, y1 = _bounds(face, transform)
    shifted = transform.copy()
    bounds = []
    for axis, (start, stop) in enumerate(((x0, x1), (y0, y1))):
        expected = size[axis]
        shift = {1: -start, -1: expected - stop, 0: (expected - stop - start) / 2}[outward[axis]]
        shifted[4 + axis] += shift
        bounds.append((max(0.0, start + shift), min(expected, stop + shift)))
    return {"artwork_layers": [{
        "face_id": face["id"],
        "artwork_transform": shifted,
        "artwork_coverage_bounds_mm": [bounds[0][0], bounds[1][0], bounds[0][1], bounds[1][1]],
        "z_index": 0,
    }]}


def front_mapping(geometry: Mapping[str, Any], front_id: str) -> dict[str, Any]:
    body = geometry["body"]
    cap = geometry["cap"]
    front_index = next(index for index, face in enumerate(body) if face["id"] == front_id)
    front = body[front_index]
    first, last = _center(body[0]), _center(body[-1])
    strip = (last[0] - first[0], last[1] - first[1])
    cap_center = _center(cap)
    attached_index = next(index for index, face in enumerate(body) if face["id"] == geometry["cap_body_id"])
    attached_center = _center(body[attached_index])
    outward = (cap_center[0] - attached_center[0], cap_center[1] - attached_center[1])
    front_transform = _side_transform_with_cap_up(front, outward)
    step = 1 if _linear_vector(front_transform, strip)[0] > 0 else -1
    dimensions = dict(geometry["dimensions_mm"])
    if front_index % 2:
        dimensions["width"], dimensions["depth"] = dimensions["depth"], dimensions["width"]
    width, depth, height = (dimensions[key] for key in ("width", "depth", "height"))
    faces = {}
    for index, (role, span) in enumerate(zip(ROLES[:4], (width, depth, width, depth))):
        face = body[(front_index + step * index) % 4]
        transform = _side_transform_with_cap_up(face, outward)
        faces[role] = _layer(face, transform, (span, height))
    attached_role = ROLES[(step * (attached_index - front_index)) % 4]
    direction = CAP_OUTWARD_DIRECTIONS["top"][attached_role]
    top_size = (width, depth)
    top_transform, = [transform for transform in _turns(cap)
                      if _direction_matches(_linear_vector(transform, outward), direction)]
    x0, y0, x1, y1 = _bounds(cap, top_transform)
    if fit_closure_dimensions((x1 - x0, y1 - y0), top_size, STROKE_PROPOSAL_GEOMETRY.dimensions) is None:
        raise ValueError("可见上盖尺寸与盒身不符")
    faces["top"] = _layer(cap, top_transform, top_size, direction)
    return {"dimensions_mm": dimensions, "faces": faces}


def _native_print_layers(configured: list[str], layers: list[str]) -> list[str]:
    requested = list(dict.fromkeys(name for name in configured if name.strip()))
    if requested and all(name in layers for name in requested):
        return requested if all(layers.count(name) == 1 for name in requested) else []
    fallback = unique_print_fallback_layer_name(layers)
    return [fallback] if fallback is not None and layers.count(fallback) == 1 else []


def bind_native_artwork(
    geometry: Mapping[str, Any],
    structure: Mapping[str, Any],
    export: Mapping[str, Any] | None,
    source: Path,
    source_sha256: str,
    artwork: Path,
    artwork_sha256: str,
    configured_print_layers: list[str],
) -> tuple[dict[str, Any] | None, str | None]:
    if not export or not export.get("success") or export.get("source_ai") != str(source) or export.get("print_pdf") != str(artwork):
        return None, "当前稿件缺少可核对的 Illustrator 印刷来源。"
    layers = export.get("layers")
    if not isinstance(layers, list) or not all(isinstance(name, str) for name in layers):
        return None, "当前稿件缺少已导出的印刷层。"
    print_layers = _native_print_layers(configured_print_layers, layers)
    if not print_layers:
        return None, "当前稿件的印刷层缺失或存在多个可能来源。"
    color_plates = [
        name for name in layers if isinstance(name, str)
        and is_process_plate_layer_name(name) and name not in _RELIEF_ONLY_PLATES
    ]
    if color_plates:
        names = "、".join(color_plates[:4])
        return None, f"当前印刷来源尚未核对「{names}」工艺层的可见图案。"
    page_size = structure["source"]["page_size"]
    body, cap = geometry["body"], geometry["cap"]
    try:
        validate_proposal_artwork(artwork, page_size, [face["points"] for face in [*body, cap]])
        choices = {face["id"]: front_mapping(geometry, face["id"]) for face in body}
    except (ArtworkMappingError, ValueError, StopIteration):
        return None, "包装印刷范围或盒面朝向与当前稿件不符。"
    if structure["source"]["sha256"] != source_sha256:
        return None, "包装结构与当前稿件不符。"
    facts = {
        "schema": SCHEMA,
        "source_sha256": source_sha256,
        "structure_hash": structure["structure_hash"],
        "artwork_sha256": artwork_sha256,
        "print_layers": print_layers,
        "page_size_mm": page_size,
        "faces": [{"id": face["id"], "points_mm": face["points"]} for face in body],
        "top_points_mm": cap["points"],
        "choices": choices,
    }
    return {**facts, "id": candidate_id(facts)}, None
