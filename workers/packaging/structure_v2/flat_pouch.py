"""Verify flat pouch outlines in the same millimetre coordinates as the print PDF."""

from __future__ import annotations

from typing import Any, Mapping

from shapely import polygonize_full, unary_union
from shapely.errors import GEOSException
from shapely.geometry import Polygon

from .dimensions import is_stroke_proposal_source
from .factory_layers import FlatPouchHint
from .pouch import (
    POUCH_MAX_HEIGHT_MM,
    POUCH_MAX_WIDTH_MM,
    POUCH_MIN_AREA_MM2,
    POUCH_MIN_HEIGHT_MM,
    POUCH_MIN_WIDTH_MM,
    POUCH_SIMILARITY,
)
from .topology import (
    TopologyError,
    _extract_lines,
    _partition_spatial_line_components,
    _proposal_source_lines,
    _snap_same_assignment,
)

Point = tuple[float, float]
FlatFace = tuple[Point, ...]
FLAT_POUCH_OUTLINE_UNVERIFIED = "structure_flat_pouch_outline_unverified"


def flat_pouch_faces(structure: Mapping[str, Any], hint: FlatPouchHint) -> tuple[FlatFace, ...]:
    if structure["faces"] or structure["folds"]:
        return ()
    source = structure["source"]
    if source["coordinate_space"] != "artboard-top-left" or not source.get("page_size"):
        return ()
    if not is_stroke_proposal_source(source):
        if any(edge["assignment"] in ("crease", "perforation") for edge in structure["edges"]):
            return ()
    lines = _proposal_source_lines(structure)
    if len(lines) < 4:
        return ()
    # Snap Illustrator rounding noise only. Partitioning bounds the work and
    # requires each candidate to stand on its own before polygonization.
    tolerance = 0.1
    allowed_counts = (2,) if hint == "pair" else (1, 2)
    panels: list[Polygon] = []
    try:
        components = _partition_spatial_line_components(lines, tolerance)
        if len(components) not in allowed_counts:
            return ()
        for component in components:
            noded = unary_union(_snap_same_assignment(component, tolerance))
            polygons, cuts, dangles, invalid = polygonize_full(_extract_lines(noded))
            if len(polygons.geoms) != 1 or not (cuts.is_empty and dangles.is_empty and invalid.is_empty):
                return ()
            panel = polygons.geoms[0]
            if panel.interiors or not _pouch_size(panel):
                return ()
            panels.append(panel)
    except (GEOSException, TopologyError):
        return ()
    if len(panels) == 2:
        first, second = panels
        if not first.disjoint(second) or not _similar_outline_sizes(first, second):
            return ()
        dx = abs(first.centroid.x - second.centroid.x)
        dy = abs(first.centroid.y - second.centroid.y)
        panels.sort(key=lambda panel: panel.centroid.x if dx >= dy else panel.centroid.y)
    return tuple(tuple(panel.exterior.coords) for panel in panels)


def _pouch_size(panel: Polygon) -> bool:
    width, height = _portrait_size(panel)
    return (
        POUCH_MIN_WIDTH_MM <= width <= POUCH_MAX_WIDTH_MM
        and POUCH_MIN_HEIGHT_MM <= height <= POUCH_MAX_HEIGHT_MM
        and panel.area >= POUCH_MIN_AREA_MM2
        and panel.area >= width * height * POUCH_SIMILARITY
    )


def _portrait_size(panel: Polygon) -> tuple[float, float]:
    x0, y0, x1, y1 = panel.bounds
    width, height = x1 - x0, y1 - y0
    return min(width, height), max(width, height)


def _similar_outline_sizes(first: Polygon, second: Polygon) -> bool:
    return (
        min(first.area, second.area) / max(first.area, second.area) >= POUCH_SIMILARITY
        and all(
            min(left, right) / max(left, right) >= POUCH_SIMILARITY
            for left, right in zip(_portrait_size(first), _portrait_size(second))
        )
    )
