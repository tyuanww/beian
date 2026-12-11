from __future__ import annotations

from collections.abc import Mapping, Sequence
from enum import Enum
from typing import Any

from shapely import STRtree, LineString, Polygon, box, unary_union
from shapely.affinity import affine_transform
from shapely.geometry.base import BaseGeometry

from .box_net import _along_size, _body_paths, _bounds, _closure_options, _cross_size
from .dimensions import STROKE_PROPOSAL_GEOMETRY, solve_body_dimensions


class SnapLockClosure(Enum):
    FOLD_ORDER_REQUIRED = "structure_snap_lock_fold_order_required"
    OPPOSITE_CLOSURE_UNVERIFIED = "structure_snap_lock_opposite_closure_unverified"


def _attached_flap(
    polygons: list[Polygon],
    tree: STRtree,
    bounds: tuple[float, float, float, float],
    side: int,
    tolerance: float,
) -> Polygon | None:
    left, top, right, bottom = bounds
    hinge = top if side < 0 else bottom
    hinge_strip = box(left, hinge - tolerance, right, hinge + tolerance)
    inside_flap = LineString([(left, hinge + side * tolerance), (right, hinge + side * tolerance)])
    required_hinge = 0.88 * (right - left)
    matches = []
    for index in tree.query(hinge_strip, predicate="intersects"):
        polygon = polygons[int(index)]
        min_x, min_y, max_x, max_y = polygon.bounds
        near_edge = max_y if side < 0 else min_y
        if (
            polygon.interiors
            or min_x < left - tolerance
            or max_x > right + tolerance
            or abs(near_edge - hinge) > tolerance
            or polygon.intersection(inside_flap).length < required_hinge
        ):
            continue
        matches.append(polygon)
    if len(matches) != 1:
        return None
    flap = matches[0]
    inside_body = LineString([(left, hinge - side * tolerance), (right, hinge - side * tolerance)])
    body_boundaries = [
        polygons[int(index)].boundary
        for index in tree.query(inside_body, predicate="intersects")
        if polygons[int(index)] is not flap
    ]
    shared_hinge = flap.boundary.intersection(unary_union(body_boundaries)).intersection(hinge_strip)
    return flap if shared_hinge.length >= required_hinge else None


def _folded_flaps(
    polygons: list[Polygon],
    tree: STRtree,
    body: Sequence[Mapping[str, Any]],
    axis: str,
    side: int,
    tolerance: float,
    width: float,
    depth: float,
) -> list[BaseGeometry]:
    footprint = box(0, 0, width, depth)
    flaps = []
    for index, panel in enumerate(body):
        left, top, right, bottom = _bounds(panel)
        if axis == "y":
            left, top, right, bottom = top, left, bottom, right
        polygon = _attached_flap(polygons, tree, (left, top, right, bottom), side, tolerance)
        if polygon is None:
            return []
        hinge = top if side < 0 else bottom
        span = width if index % 2 == 0 else depth
        origin = left - (span - (right - left)) / 2
        hinge_on_top = (1, 0, 0, side, -origin, -side * hinge)
        hinge_on_right = (0, -side, 1, 0, width + side * hinge, -origin)
        hinge_on_bottom = (-1, 0, 0, -side, width + origin, depth + side * hinge)
        hinge_on_left = (0, side, -1, 0, -side * hinge, depth + origin)
        projection = (hinge_on_top, hinge_on_right, hinge_on_bottom, hinge_on_left)
        folded = affine_transform(polygon, projection[index])
        clipped = folded.intersection(footprint)
        if folded.area - clipped.area > 0.02 * footprint.area:
            return []
        flaps.append(clipped)
    return flaps


def _overlapping_notches(flaps: Sequence[BaseGeometry], opening_area: float) -> bool:
    if len(flaps) != 4:
        return False
    major, side, opposite, opposite_side = flaps
    enough_side_material = min(side.area, opposite_side.area) >= 0.08 * opening_area
    separate_side_flaps = side.intersection(opposite_side).area <= 0.01 * opening_area
    if not (enough_side_material and separate_side_flaps):
        return False
    main_flaps_overlap = major.intersection(opposite).area >= 0.05 * opening_area
    if not main_flaps_overlap:
        return False
    major_recess = major.convex_hull.difference(major)
    opposite_recess = opposite.convex_hull.difference(opposite)
    return (
        major_recess.intersection(opposite).area >= 0.02 * opening_area
        and opposite_recess.intersection(major).area >= 0.02 * opening_area
        and unary_union(flaps).area >= 0.98 * opening_area
    )


def detect_snap_lock_closure(
    candidates: Sequence[Mapping[str, Any]],
    source_polygons: list[Polygon],
    tolerance: float,
    *,
    appearances: list[dict[str, Any] | None] | None = None,
) -> SnapLockClosure | None:
    dimensions = STROKE_PROPOSAL_GEOMETRY.dimensions
    search_state = [0]
    result = None
    verified_snap_lock = False
    for axis in ("x", "y"):
        body_paths = _body_paths(candidates, axis, tolerance, dimensions, search_state)
        if not body_paths:
            continue
        polygons = source_polygons if axis == "x" else [
            affine_transform(polygon, (0, 1, 1, 0, 0, 0)) for polygon in source_polygons
        ]
        tree = STRtree(polygons)
        for body in body_paths:
            solved = solve_body_dimensions(
                {
                    role: (_along_size(panel, axis), _cross_size(panel, axis))
                    for role, panel in zip(("front", "right", "back", "left"), body)
                },
                dimensions,
            )
            if solved is None:
                continue
            width, depth = solved["width"], solved["depth"]
            snap_lock_sides = set()
            for side in (-1, 1):
                flaps = _folded_flaps(polygons, tree, body, axis, side, tolerance, width, depth)
                if _overlapping_notches(flaps, width * depth) or _overlapping_notches(
                    flaps[1:] + flaps[:1], width * depth,
                ):
                    snap_lock_sides.add(side)
            if not snap_lock_sides:
                continue
            closures = _closure_options(candidates, body, axis, tolerance, dimensions, solved)
            opposite = closures[-next(iter(snap_lock_sides))] if len(snap_lock_sides) == 1 else []
            if len(snap_lock_sides) == 2 or opposite:
                if appearances is None:
                    return SnapLockClosure.FOLD_ORDER_REQUIRED
                verified_snap_lock = True
            else:
                result = SnapLockClosure.OPPOSITE_CLOSURE_UNVERIFIED
            if appearances is not None:
                if len(opposite) == 1 and opposite[0]["closure_kind"] in {"full", "clearance"}:
                    cap = opposite[0]
                    appearances.append({
                        "body": body,
                        "cap": cap["primary_face"],
                        "cap_body_id": cap["members"][0]["attached_body_face_id"],
                        "dimensions_mm": solved,
                    })
                else:
                    appearances.append(None)
    return SnapLockClosure.FOLD_ORDER_REQUIRED if verified_snap_lock else result
