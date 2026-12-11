#include "curve_flatten.js"
#include "unattended_host.jsx"

function readUtf8(pathValue) {
    var file = new File(pathValue);
    file.encoding = "UTF-8";
    if (!file.open("r")) {
        throw new Error("Cannot open config: " + pathValue);
    }
    var text = file.read();
    file.close();
    return text;
}

function appendUtf8(pathValue, text) {
    var file = new File(pathValue);
    file.encoding = "UTF-8";
    if (!file.open("a")) {
        return;
    }
    file.writeln(text);
    file.close();
}

function jsonEscape(value) {
    return String(value)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n")
        .replace(/\t/g, "\\t");
}

function jsonStringify(value) {
    if (value === null) {
        return "null";
    }
    var valueType = typeof value;
    if (valueType === "string") {
        return '"' + jsonEscape(value) + '"';
    }
    if (valueType === "number" || valueType === "boolean") {
        return String(value);
    }
    var index;
    var parts = [];
    if (value instanceof Array) {
        for (index = 0; index < value.length; index += 1) {
            parts.push(jsonStringify(value[index]));
        }
        return "[" + parts.join(",") + "]";
    }
    for (var key in value) {
        if (value.hasOwnProperty(key) && typeof value[key] !== "undefined") {
            parts.push('"' + jsonEscape(key) + '":' + jsonStringify(value[key]));
        }
    }
    return "{" + parts.join(",") + "}";
}

function savePdf(documentRef, pathValue) {
    var output = new File(pathValue);
    if (output.exists) {
        output.remove();
    }
    var options = new PDFSaveOptions();
    options.preserveEditability = false;
    options.acrobatLayers = false;
    options.generateThumbnails = false;
    options.optimization = true;
    options.viewAfterSaving = false;
    options.artboardRange = "1";
    documentRef.saveAs(output, options);
}

function exactAssignment(value) {
    var text = String(value || "").toLowerCase();
    var prefix = "packaging:";
    if (text.indexOf(prefix) !== 0) {
        return null;
    }
    var assignment = text.substring(prefix.length);
    if (
        assignment === "cut" ||
        assignment === "crease" ||
        assignment === "perforation" ||
        assignment === "glue" ||
        assignment === "ignore"
    ) {
        return assignment;
    }
    return null;
}

function configuredAssignment(config, groupName, key) {
    if (!config.semantic_assignments || !config.semantic_assignments[groupName]) {
        return null;
    }
    var mapping = config.semantic_assignments[groupName];
    if (!mapping.hasOwnProperty(key)) {
        return null;
    }
    return exactAssignment("packaging:" + mapping[key]);
}

function explicitProductionRole(note, name) {
    note = String(note || "").toLowerCase();
    name = String(name || "").toLowerCase();
    if (note.indexOf("packaging:dimension") === 0 || name.indexOf("packaging:dimension") === 0) {
        return "dimension";
    }
    if (note.indexOf("packaging:production") === 0 || name.indexOf("packaging:production") === 0) {
        return "production";
    }
    return null;
}

function spotName(item) {
    try {
        if (item.stroked && item.strokeColor && item.strokeColor.typename === "SpotColor") {
            return item.strokeColor.spot.name;
        }
    } catch (error) {
        return null;
    }
    return null;
}

function assignmentOf(item, config) {
    var assignment = exactAssignment(item.note);
    if (assignment !== null) {
        return assignment;
    }
    assignment = exactAssignment(item.name);
    if (assignment !== null) {
        return assignment;
    }
    assignment = exactAssignment(item.layer ? item.layer.name : "");
    if (assignment !== null) {
        return assignment;
    }
    var layerName = item.layer ? item.layer.name : "";
    assignment = configuredAssignment(config, "layers", layerName);
    if (assignment !== null) {
        return assignment;
    }
    var name = spotName(item);
    if (name !== null) {
        assignment = configuredAssignment(config, "spots", name);
        if (assignment !== null) {
            return assignment;
        }
    }
    return null;
}

function isFactoryKnifeLayerName(name) {
    return name === "刀版" || name === "刀线";
}

function isDebossPlateLayerName(name) {
    return name === "激凹" || name === "击凹";
}

function isProcessPlateLayerName(name) {
    var n = String(name || "");
    return n.indexOf("激凹") >= 0 || n.indexOf("击凹") >= 0 || n.indexOf("击凸") >= 0 || n.indexOf("哑油") >= 0 ||
        n.indexOf("垫白") >= 0 || n.indexOf("丝印") >= 0 || n.indexOf("注塑") >= 0 ||
        n.indexOf("漏银") >= 0 || n.indexOf("烫") >= 0;
}

function isPrintOrProcessPlateLayerName(name) {
    return String(name || "").indexOf("印刷") >= 0 || isProcessPlateLayerName(name);
}

function isNeverDefaultProposalLayerName(name) {
    var n = String(name || "");
    return n.indexOf("印刷") >= 0 || n === "表" || n.indexOf("标注") >= 0 || n.indexOf("码") >= 0;
}

function shouldSkipInventoryLayerName(name) {
    var n = String(name || "");
    if (n === "表") {
        return true;
    }
    if (n.indexOf("标注") >= 0) {
        return true;
    }
    if (n === "Dimensions" || n.indexOf("尺寸") >= 0) {
        return true;
    }
    return false;
}

function isPrintFallbackEligibleLayerName(name) {
    return name.length > 0 &&
        !isFactoryKnifeLayerName(name) &&
        name !== "上刀线" &&
        !isProcessPlateLayerName(name) &&
        !isNeverDefaultProposalLayerName(name);
}

function uniqueFactoryKnifeLayerName(layerNames) {
    if (!layerNames || !(layerNames instanceof Array)) {
        return null;
    }
    var upperKnife = 0;
    var daoBan = 0;
    var daoXian = 0;
    var index;
    for (index = 0; index < layerNames.length; index += 1) {
        if (layerNames[index] === "上刀线") {
            upperKnife += 1;
        } else if (layerNames[index] === "刀版") {
            daoBan += 1;
        } else if (layerNames[index] === "刀线") {
            daoXian += 1;
        }
    }
    if (daoBan === 1 && daoXian === 0) {
        return "刀版";
    }
    if (daoXian === 1 && daoBan === 0) {
        return "刀线";
    }
    return upperKnife === 1 ? "上刀线" : null;
}

function uniquePrintFallbackLayerName(layerNames) {
    if (!layerNames || !(layerNames instanceof Array)) {
        return null;
    }
    var eligible = [];
    var index;
    var name;
    var prior;
    var seen;
    for (index = 0; index < layerNames.length; index += 1) {
        name = String(layerNames[index] || "");
        if (!isPrintFallbackEligibleLayerName(name)) {
            continue;
        }
        seen = false;
        for (prior = 0; prior < eligible.length; prior += 1) {
            if (eligible[prior] === name) {
                seen = true;
                break;
            }
        }
        if (!seen) {
            eligible.push(name);
        }
    }
    return eligible.length === 1 ? eligible[0] : null;
}

function configuredProposalLayer(item, config) {
    if (!item.layer || !config.proposal_layers || !(config.proposal_layers instanceof Array)) {
        return false;
    }
    var layerName = String(item.layer.name || "");
    if (isPrintOrProcessPlateLayerName(layerName)) {
        return false;
    }
    for (var index = 0; index < config.proposal_layers.length; index += 1) {
        if (layerName === String(config.proposal_layers[index] || "")) {
            if (isFactoryKnifeLayerName(layerName)) {
                return item.stroked || item.filled;
            }
            return item.stroked && !item.filled;
        }
    }
    return false;
}

function proposalLayerKey(layer) {
    if (!layer) {
        return null;
    }
    var parts = [];
    var current = layer;
    var guard = 0;
    while (current && guard < 32) {
        var parent = null;
        try {
            parent = current.parent;
        } catch (error) {
            parent = null;
        }
        var position = -1;
        try {
            if (parent && parent.layers) {
                for (var index = 0; index < parent.layers.length; index += 1) {
                    if (parent.layers[index] === current) {
                        position = index;
                        break;
                    }
                }
            }
        } catch (error) {
            position = -1;
        }
        if (position < 0) {
            try {
                position = Number(current.zOrderPosition);
            } catch (error) {
                position = -1;
            }
        }
        if (!isFinite(position) || position < 0 || Math.floor(position) !== position) {
            return null;
        }
        parts.unshift(String(position));
        if (!parent || String(parent.typename || "") !== "Layer") {
            break;
        }
        current = parent;
        guard += 1;
    }
    return parts.length > 0 ? parts.join("/") : null;
}

function roundedPreviewNumber(value) {
    return Math.round(Number(value) * 1000) / 1000;
}

function proposalPreviewPath(item, artboardLeft, artboardTop) {
    try {
        var points = item.pathPoints;
        if (!points || points.length < 2 || points.length > 256) {
            return null;
        }
        var previewPoints = [];
        for (var index = 0; index < points.length; index += 1) {
            var anchor = structurePoint(points[index].anchor, artboardLeft, artboardTop);
            var left = structurePoint(points[index].leftDirection, artboardLeft, artboardTop);
            var right = structurePoint(points[index].rightDirection, artboardLeft, artboardTop);
            var values = [anchor[0], anchor[1], left[0], left[1], right[0], right[1]];
            for (var valueIndex = 0; valueIndex < values.length; valueIndex += 1) {
                if (!isFinite(values[valueIndex]) || Math.abs(values[valueIndex]) > 10000000) {
                    return null;
                }
                values[valueIndex] = roundedPreviewNumber(values[valueIndex]);
            }
            previewPoints.push(values);
        }
        return {closed: Boolean(item.closed), points: previewPoints};
    } catch (error) {
        return null;
    }
}

var MAX_STRUCTURE_PATHS = 5000;
var MAX_STRUCTURE_PATH_EDGES = 4096;
var MAX_SEMANTIC_ANCESTORS = 256;
var MAX_PROPOSAL_PREVIEW_PATHS = 5000;
var MAX_PROPOSAL_PREVIEW_POINTS = 20000;
var MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER = 512;

function appendProposalPreview(candidate, item, artboardLeft, artboardTop, budget) {
    if (!budget || typeof budget.paths !== "number" || typeof budget.points !== "number") {
        return;
    }
    if (!(candidate.preview_paths instanceof Array)) {
        candidate.preview_paths = [];
        candidate.preview_truncated = false;
    }
    if (
        candidate.preview_paths.length >= MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER ||
        budget.paths >= MAX_PROPOSAL_PREVIEW_PATHS ||
        budget.points + 2 > MAX_PROPOSAL_PREVIEW_POINTS
    ) {
        candidate.preview_truncated = true;
        return;
    }
    var preview = proposalPreviewPath(item, artboardLeft, artboardTop);
    if (
        preview === null ||
        budget.points + preview.points.length > MAX_PROPOSAL_PREVIEW_POINTS
    ) {
        candidate.preview_truncated = true;
        return;
    }
    candidate.preview_paths.push(preview);
    budget.paths += 1;
    budget.points += preview.points.length;
}

function recordProposalLayerCandidate(candidates, layerKeys, item, artboardLeft, artboardTop, previewBudget) {
    if (!item.layer) {
        return false;
    }
    var layerName = String(item.layer.name || "");
    if (isPrintOrProcessPlateLayerName(layerName) ||
        (item.filled ? !isFactoryKnifeLayerName(layerName) : !item.stroked)) {
        return false;
    }
    var layerKey = proposalLayerKey(item.layer);
    if (layerName.length === 0 || layerKey === null) {
        return false;
    }
    for (var keyIndex = 0; keyIndex < layerKeys.length; keyIndex += 1) {
        if (layerKeys[keyIndex] === layerKey) {
            candidates[keyIndex].stroke_only_path_count += 1;
            appendProposalPreview(candidates[keyIndex], item, artboardLeft, artboardTop, previewBudget);
            return false;
        }
    }
    var ambiguousName = false;
    for (var index = 0; index < candidates.length; index += 1) {
        if (candidates[index].name === layerName) {
            candidates[index].ambiguous_name = true;
            ambiguousName = true;
        }
    }
    // Inventory is a bounded menu. Unique 刀版/刀线 may later enter proposal
    // mode in this same export; this function still does not choose them.
    if (candidates.length >= 128) {
        return true;
    }
    var candidate = {
        name: layerName,
        stroke_only_path_count: 1
    };
    if (ambiguousName) {
        candidate.ambiguous_name = true;
    }
    appendProposalPreview(candidate, item, artboardLeft, artboardTop, previewBudget);
    candidates.push(candidate);
    layerKeys.push(layerKey);
    return false;
}

function recordPreviewPlateCandidate(plates, plateKeys, proposalLayerKeys, item, artboardLeft, artboardTop, previewBudget) {
    if (!item.layer) {
        return false;
    }
    var layerName = String(item.layer.name || "");
    if (isFactoryKnifeLayerName(layerName)) {
        return false;
    }
    if (!isPrintOrProcessPlateLayerName(layerName) && item.stroked && !item.filled) {
        return false;
    }
    var layerKey = proposalLayerKey(item.layer);
    if (layerName.length === 0 || layerKey === null) {
        return false;
    }
    for (var proposalIndex = 0; proposalIndex < proposalLayerKeys.length; proposalIndex += 1) {
        if (proposalLayerKeys[proposalIndex] === layerKey) {
            return false;
        }
    }
    for (var keyIndex = 0; keyIndex < plateKeys.length; keyIndex += 1) {
        if (plateKeys[keyIndex] === layerKey) {
            appendProposalPreview(plates[keyIndex], item, artboardLeft, artboardTop, previewBudget);
            return false;
        }
    }
    var ambiguousName = false;
    for (var index = 0; index < plates.length; index += 1) {
        if (plates[index].name === layerName) {
            plates[index].ambiguous_name = true;
            ambiguousName = true;
        }
    }
    if (plates.length >= 128) {
        return true;
    }
    var plate = {name: layerName};
    if (ambiguousName) {
        plate.ambiguous_name = true;
    }
    appendProposalPreview(plate, item, artboardLeft, artboardTop, previewBudget);
    plates.push(plate);
    plateKeys.push(layerKey);
    return false;
}

function inventoryItemType(item) {
    try {
        return String(item.typename || "");
    } catch (typeError) {
        return "";
    }
}

function inventoryCollection(item, name) {
    try {
        return item[name];
    } catch (readError) {
        return null;
    }
}

function visitInventoryCollection(items, visit) {
    if (!items || typeof items.length !== "number") {
        return;
    }
    var count = items.length;
    var index;
    for (index = 0; index < count; index += 1) {
        if (visitInventoryNode(items[index], visit) === false) {
            return false;
        }
    }
}

function visitInventoryNode(item, visit) {
    if (!item) {
        return;
    }
    var type = inventoryItemType(item);
    if (type === "GroupItem") {
        return visitInventoryCollection(
            inventoryCollection(item, "pageItems") || inventoryCollection(item, "pathItems"),
            visit
        );
    }
    if (type === "CompoundPathItem") {
        return visitInventoryCollection(inventoryCollection(item, "pathItems"), visit);
    }
    return visit(item);
}

function eachInventoryPathItem(documentRef, visit) {
    var usedLayerItems = false;
    function walkLayer(layer) {
        if (!layer) {
            return;
        }
        var layerName = "";
        try {
            layerName = String(layer.name || "");
        } catch (nameError) {
            layerName = "";
        }
        if (shouldSkipInventoryLayerName(layerName)) {
            return;
        }
        var pageItems = inventoryCollection(layer, "pageItems");
        var pathItems = inventoryCollection(layer, "pathItems");
        if (pageItems && typeof pageItems.length === "number" && pageItems.length > 0) {
            usedLayerItems = true;
            visitInventoryCollection(pageItems, visit);
        } else if (pathItems && typeof pathItems.length === "number" && pathItems.length > 0) {
            usedLayerItems = true;
            visitInventoryCollection(pathItems, visit);
        }
        var nested = inventoryCollection(layer, "layers");
        if (nested && nested.length) {
            var nestedCount = nested.length;
            var nestedIndex;
            for (nestedIndex = 0; nestedIndex < nestedCount; nestedIndex += 1) {
                walkLayer(nested[nestedIndex]);
            }
        }
    }
    if (documentRef && documentRef.layers && documentRef.layers.length) {
        var topCount = documentRef.layers.length;
        var topIndex;
        for (topIndex = 0; topIndex < topCount; topIndex += 1) {
            walkLayer(documentRef.layers[topIndex]);
        }
    }
    if (!usedLayerItems && documentRef && documentRef.pathItems) {
        var all = documentRef.pathItems;
        var total = all.length;
        var pathIndex;
        for (pathIndex = 0; pathIndex < total; pathIndex += 1) {
            if (visit(all[pathIndex]) === false) {
                break;
            }
        }
    }
}

function samePoint(left, right) {
    return Math.abs(left[0] - right[0]) <= 0.001 && Math.abs(left[1] - right[1]) <= 0.001;
}

function hasCurve(currentPoint, nextPoint) {
    return !samePoint(currentPoint.rightDirection, currentPoint.anchor) ||
        !samePoint(nextPoint.leftDirection, nextPoint.anchor);
}

function hasFactoryStrokeGeometry(points, closed) {
    var count = points.length;
    var segments = closed ? count : count - 1;
    for (var index = 0; index < segments; index += 1) {
        var first = points[index];
        var next = points[(index + 1) % count];
        if (!samePoint(first.anchor, next.anchor) || hasCurve(first, next)) {
            return true;
        }
    }
    return false;
}

function factoryItemVisibility(item) {
    // Inventory runs while top-level layers are temporarily hidden.
    try {
        for (var current = item, depth = 0; current && depth < MAX_SEMANTIC_ANCESTORS;
             current = current.parent, depth += 1) {
            if (current.typename === "Layer") {
                return true;
            }
            if (current.hidden === true || current.opacity === 0) {
                return false;
            }
        }
    } catch (error) {
        return null;
    }
    return null;
}

function usesRegistrationSpot(item, property) {
    if (typeof ColorModel === "undefined") {
        return false;
    }
    try {
        var color = item[property];
        return color && color.typename === "SpotColor" && color.spot &&
            color.spot.colorType === ColorModel.REGISTRATION;
    } catch (error) {
        return false;
    }
}

function factoryProductionMark(item) {
    for (var current = item, depth = 0; current && depth < MAX_SEMANTIC_ANCESTORS;
         current = current.parent, depth += 1) {
        if (current.typename === "Layer" || current.typename === "Document") {
            break;
        }
        if (explicitProductionRole(current.note, current.name) !== null) {
            return current;
        }
    }
    if (item.typename === "PathItem" &&
        ((item.filled && usesRegistrationSpot(item, "fillColor")) ||
         (item.stroked && usesRegistrationSpot(item, "strokeColor")))) {
        var parent = item.parent;
        return parent && parent.typename === "CompoundPathItem" ? parent : item;
    }
    return null;
}

function uniquePush(values, value) {
    for (var index = 0; index < values.length; index += 1) {
        if (values[index] === value) {
            return;
        }
    }
    values.push(value);
}

function hasFatalStructureError(errors) {
    for (var index = 0; index < errors.length; index += 1) {
        if (errors[index] === "structure_curve_complexity_exceeded" || errors[index] === "structure_limit_exceeded") {
            return true;
        }
    }
    return false;
}

function structurePoint(raw, artboardLeft, artboardTop) {
    return [raw[0] - artboardLeft, artboardTop - raw[1]];
}

function exportSemanticPath(item, pathIndex, assignment, structure, errors, artboardLeft, artboardTop) {
    var points = item.pathPoints;
    if (!points || points.length < 2) {
        uniquePush(errors, "structure_path_too_short");
        return 0;
    }
    var segmentCount = item.closed ? points.length : points.length - 1;
    var localVertices = [];
    var localEdges = [];
    var localRepairs = [];
    var firstVertexId = null;
    var previousVertexId = null;
    var vertexIndex = 0;
    var pointIndex;
    for (pointIndex = 0; pointIndex < segmentCount; pointIndex += 1) {
        var nextIndex = (pointIndex + 1) % points.length;
        var curved = hasCurve(points[pointIndex], points[nextIndex]);
        var flattened = curved ? flattenCubicSegment(
            points[pointIndex].anchor,
            points[pointIndex].rightDirection,
            points[nextIndex].leftDirection,
            points[nextIndex].anchor,
            structure.source.geometry.curve_tolerance,
            12
        ) : [points[pointIndex].anchor, points[nextIndex].anchor];
        if (flattened === null || flattened.length - 1 > 256 ||
            localEdges.length + flattened.length - 1 > MAX_STRUCTURE_PATH_EDGES) {
            uniquePush(errors, "structure_curve_complexity_exceeded");
            return 0;
        }
        if (curved) {
            localRepairs.push({
                kind: "bezier_flatten",
                source_ref: "path:" + pathIndex + "/segment:" + pointIndex,
                output_segments: flattened.length - 1
            });
        }
        var currentVertexId = previousVertexId;
        if (currentVertexId === null) {
            currentVertexId = "v-" + pathIndex + "-" + vertexIndex;
            vertexIndex += 1;
            var firstPoint = structurePoint(flattened[0], artboardLeft, artboardTop);
            localVertices.push({id: currentVertexId, x: firstPoint[0], y: firstPoint[1]});
            firstVertexId = currentVertexId;
        }
        for (var pieceIndex = 1; pieceIndex < flattened.length; pieceIndex += 1) {
            var closesPath = item.closed && pointIndex === segmentCount - 1 && pieceIndex === flattened.length - 1;
            var nextVertexId = closesPath ? firstVertexId : "v-" + pathIndex + "-" + vertexIndex;
            if (!closesPath) {
                vertexIndex += 1;
                var converted = structurePoint(flattened[pieceIndex], artboardLeft, artboardTop);
                localVertices.push({id: nextVertexId, x: converted[0], y: converted[1]});
            }
            localEdges.push({
                id: "e-" + pathIndex + "-" + pointIndex + "-" + (pieceIndex - 1),
                start: currentVertexId,
                end: nextVertexId,
                assignment: assignment,
                source_refs: ["path:" + pathIndex + "/segment:" + pointIndex]
            });
            currentVertexId = nextVertexId;
        }
        previousVertexId = currentVertexId;
    }
    if (structure.edges.length + localEdges.length > 20000) {
        uniquePush(errors, "structure_limit_exceeded");
        return 0;
    }
    for (pointIndex = 0; pointIndex < localVertices.length; pointIndex += 1) {
        structure.vertices.push(localVertices[pointIndex]);
    }
    for (pointIndex = 0; pointIndex < localEdges.length; pointIndex += 1) {
        structure.edges.push(localEdges[pointIndex]);
    }
    structure.source.geometry.generated_line_segments += localEdges.length;
    structure.source.geometry.curved_source_segments += localRepairs.length;
    for (pointIndex = 0; pointIndex < localRepairs.length && structure.source.geometry.repairs.length < 100; pointIndex += 1) {
        structure.source.geometry.repairs.push(localRepairs[pointIndex]);
    }
    if (localRepairs.length > 0) {
        uniquePush(structure.validation.warnings, "structure_curve_flattened");
        if (structure.source.geometry.repairs.length < structure.source.geometry.curved_source_segments) {
            uniquePush(structure.validation.warnings, "structure_repair_ledger_truncated");
        }
    }
    return localEdges.length;
}

function findLockState(states, target) {
    for (var index = 0; index < states.length; index += 1) {
        if (states[index].target === target) {
            return index;
        }
    }
    return -1;
}

function semanticNodeType(target) {
    try {
        return String(target.typename);
    } catch (error) {
        return "Unknown";
    }
}

function isSemanticLockableType(typeName) {
    return typeName === "Layer" ||
        typeName === "GroupItem" ||
        typeName === "CompoundPathItem" ||
        typeName === "PathItem" ||
        typeName === "SymbolItem" ||
        typeName === "PlacedItem" ||
        typeName === "RasterItem" ||
        typeName === "TextFrame" ||
        typeName === "MeshItem" ||
        typeName === "PluginItem" ||
        typeName === "GraphItem" ||
        typeName === "LegacyTextItem";
}

function findSemanticAncestor(chain, target) {
    for (var index = 0; index < chain.length; index += 1) {
        if (chain[index] === target) {
            return index;
        }
    }
    return -1;
}

function readSemanticParent(target, issues) {
    try {
        return target.parent;
    } catch (parentError) {
        // Some compound paths and symbols proxy parent through a host object.
        // Their layer is still a safe ancestor and lets the outer lock restore.
        try {
            var layer = target.layer;
            if (layer !== target) {
                issues.push("ancestor_parent_via_layer:" + semanticNodeType(target));
                return layer;
            }
        } catch (layerError) {
            // Report below after both host properties have been attempted.
        }
        issues.push("ancestor_parent_unreadable:" + semanticNodeType(target));
        return null;
    }
}

function setSemanticLocked(target, value) {
    var setterError = null;
    try {
        target.locked = value;
    } catch (error) {
        setterError = error;
    }
    try {
        // Illustrator host setters can mutate successfully and then throw.
        // Verify the observable state before deciding whether rollback failed.
        if (Boolean(target.locked) === Boolean(value)) {
            return null;
        }
    } catch (verificationError) {
        if (setterError !== null) {
            return setterError.message + " | lock verification failed: " + verificationError.message;
        }
        return "lock verification failed: " + verificationError.message;
    }
    if (setterError !== null) {
        return setterError.message;
    }
    return "locked state did not change";
}

function unlockSemanticAncestors(item, lockStates, issues) {
    var chain = [];
    var current = item;
    var depth = 0;
    while (current !== null && current !== undefined && depth < MAX_SEMANTIC_ANCESTORS) {
        var typeName = semanticNodeType(current);
        if (typeName === "Document") {
            break;
        }
        if (findSemanticAncestor(chain, current) >= 0) {
            issues.push("ancestor_cycle:" + typeName);
            break;
        }
        chain.push(current);
        current = readSemanticParent(current, issues);
        depth += 1;
    }
    if (depth >= MAX_SEMANTIC_ANCESTORS) {
        issues.push("ancestor_depth_exceeded");
    }
    for (var index = chain.length - 1; index >= 0; index -= 1) {
        var target = chain[index];
        if (findLockState(lockStates, target) >= 0) {
            continue;
        }
        var targetType = semanticNodeType(target);
        if (!isSemanticLockableType(targetType)) {
            issues.push("ancestor_lock_unsupported:" + targetType);
            continue;
        }
        var locked = false;
        try {
            locked = Boolean(target.locked);
        } catch (error) {
            // One unsupported host node must not block the rest of the chain.
            issues.push("ancestor_lock_unreadable:" + targetType);
            continue;
        }
        if (locked) {
            // Record the original state before touching the host object.  Some
            // Illustrator proxy setters change state and then throw.
            lockStates.push({target: target, locked: true, typeName: targetType});
            var unlockFailure = setSemanticLocked(target, false);
            if (unlockFailure !== null) {
                issues.push("ancestor_unlock_failed:" + targetType);
                throw new Error("Cannot unlock semantic ancestor " + targetType + ": " + unlockFailure);
            }
        }
    }
}

function hideSemanticItems(items) {
    var state = {items: [], locks: [], issues: []};
    for (var index = 0; index < items.length; index += 1) {
        var item = items[index];
        try {
            state.items.push({item: item, hidden: item.hidden});
            unlockSemanticAncestors(item, state.locks, state.issues);
            item.hidden = true;
        } catch (error) {
            var restoreFailure = null;
            try {
                restoreSemanticItems(state);
            } catch (restoreError) {
                restoreFailure = restoreError.message;
            }
            var hideMessage = "Cannot hide semantic object path:" + index + " " + error.message;
            if (restoreFailure !== null) {
                hideMessage += " | " + restoreFailure;
            }
            throw new Error(hideMessage);
        }
    }
    return state;
}

function restoreSemanticItems(state) {
    if (state === null || state === undefined) {
        return;
    }
    var failures = [];
    for (var itemIndex = state.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
        try {
            state.items[itemIndex].item.hidden = state.items[itemIndex].hidden;
        } catch (itemError) {
            failures.push("hidden:" + itemIndex + ":" + itemError.message);
        }
    }
    for (var lockIndex = state.locks.length - 1; lockIndex >= 0; lockIndex -= 1) {
        var lockFailure = setSemanticLocked(
            state.locks[lockIndex].target,
            state.locks[lockIndex].locked
        );
        if (lockFailure !== null) {
            failures.push("locked:" + state.locks[lockIndex].typeName + ":" + lockFailure);
        }
    }
    if (failures.length > 0) {
        throw new Error("Cannot fully restore semantic objects: " + failures.join(" | "));
    }
}

function withHiddenSemanticItems(items, callback) {
    var state = hideSemanticItems(items);
    var callbackError = null;
    try {
        callback();
    } catch (error) {
        callbackError = error;
    }
    var restoreError = null;
    try {
        restoreSemanticItems(state);
    } catch (error) {
        restoreError = error;
    }
    if (callbackError !== null && restoreError !== null) {
        throw new Error(callbackError.message + " | " + restoreError.message);
    }
    if (callbackError !== null) {
        throw callbackError;
    }
    if (restoreError !== null) {
        throw restoreError;
    }
}

function isOnHiddenLayer(item) {
    try {
        var layer = item.layer;
        for (var depth = 0; layer && layer.typename === "Layer" && depth < MAX_SEMANTIC_ANCESTORS; depth += 1) {
            if (layer.visible === false) {
                return true;
            }
            layer = layer.parent;
        }
    } catch (error) {
        // Keep the object in the hide pass when its exclusion cannot be verified.
    }
    return false;
}

function semanticItemsOnVisibleLayers(items) {
    var visibleItems = [];
    for (var index = 0; index < items.length; index += 1) {
        if (!isOnHiddenLayer(items[index])) {
            visibleItems.push(items[index]);
        }
    }
    return visibleItems;
}

function normalizedPrintLayerNames(values) {
    if (!(values instanceof Array)) {
        throw new Error("print_layers must be an array");
    }
    var names = [];
    for (var index = 0; index < values.length; index += 1) {
        var name = String(values[index] || "");
        if (name.length < 1) {
            continue;
        }
        var duplicate = false;
        for (var prior = 0; prior < names.length; prior += 1) {
            if (names[prior] === name) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate) {
            names.push(name);
        }
    }
    if (names.length < 1) {
        throw new Error("print_layers must name at least one explicit artwork layer");
    }
    return names;
}

function containsExactLayerName(names, name) {
    for (var index = 0; index < names.length; index += 1) {
        if (names[index] === name) {
            return true;
        }
    }
    return false;
}

function restorePrintLayers(state) {
    var failures = [];
    for (var index = state.length - 1; index >= 0; index -= 1) {
        try {
            state[index].layer.visible = state[index].visible;
            if (Boolean(state[index].layer.visible) !== state[index].visible) {
                throw new Error("visibility did not change");
            }
        } catch (error) {
            failures.push(state[index].name + ":" + error.message);
        }
    }
    if (failures.length > 0) {
        throw new Error("Cannot fully restore artwork layers: " + failures.join(" | "));
    }
}

function isolateConfiguredPrintLayers(documentRef, configuredNames) {
    var requested = normalizedPrintLayerNames(configuredNames);
    var topNames = [];
    var topIndex;
    for (topIndex = 0; topIndex < documentRef.layers.length; topIndex += 1) {
        topNames.push(String(documentRef.layers[topIndex].name || ""));
    }
    var names = [];
    var foundExact = true;
    var requestIndex;
    for (requestIndex = 0; requestIndex < requested.length; requestIndex += 1) {
        if (!containsExactLayerName(topNames, requested[requestIndex])) {
            foundExact = false;
            break;
        }
        names.push(requested[requestIndex]);
    }
    if (!foundExact) {
        var fallback = uniquePrintFallbackLayerName(topNames);
        if (fallback === null) {
            throw new Error(
                "Configured artwork layer not found: " + requested.join(",") +
                " | layers: " + topNames.join(",")
            );
        }
        names = [fallback];
    }
    var state = [];
    var found = [];
    var failure = null;
    try {
        for (var index = 0; index < documentRef.layers.length; index += 1) {
            var layer = documentRef.layers[index];
            var layerName = String(layer.name || "");
            var visible = Boolean(layer.visible);
            state.push({layer: layer, name: layerName, visible: visible});
            var shouldShow = containsExactLayerName(names, layerName);
            layer.visible = shouldShow;
            if (Boolean(layer.visible) !== shouldShow) {
                throw new Error("Cannot set artwork layer visibility: " + layerName);
            }
            if (shouldShow) {
                found.push(layerName);
            }
        }
        for (var nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
            if (!containsExactLayerName(found, names[nameIndex])) {
                throw new Error(
                    "Configured artwork layer not found: " + names[nameIndex] +
                    " | layers: " + topNames.join(",")
                );
            }
        }
    } catch (error) {
        failure = error;
    }
    if (failure !== null) {
        var restoreError = null;
        try {
            restorePrintLayers(state);
        } catch (error) {
            restoreError = error;
        }
        if (restoreError !== null) {
            throw new Error(failure.message + " | " + restoreError.message);
        }
        throw failure;
    }
    return state;
}

var UNFOLDED_PROTOCOL = "beian.illustrator.export/2";

function unfoldedRoleListed(roles, role) {
    var index;
    for (index = 0; index < roles.length; index += 1) {
        if (roles[index] === role) {
            return true;
        }
    }
    return false;
}

function unfoldedHelperRole(item) {
    var note = "";
    var name = "";
    var layerName = "";
    var assignment;
    try {
        note = String(item.note || "");
    } catch (noteError) {
        note = "";
    }
    try {
        name = String(item.name || "");
    } catch (nameError) {
        name = "";
    }
    assignment = exactAssignment(note);
    if (assignment === null) {
        assignment = exactAssignment(name);
    }
    if (assignment === "cut" || assignment === "crease" || assignment === "perforation" || assignment === "glue") {
        return assignment === "crease" ? "crease" : "cut";
    }
    var productionRole = explicitProductionRole(note, name);
    if (productionRole !== null) {
        return productionRole;
    }
    try {
        layerName = item.layer ? String(item.layer.name || "") : "";
    } catch (layerError) {
        layerName = "";
    }
    if (isFactoryKnifeLayerName(layerName)) {
        return "cut";
    }
    if (layerName === "Dimensions" || layerName.indexOf("尺寸") >= 0) {
        return "dimension";
    }
    if (layerName === "表" || layerName.indexOf("标注") >= 0) {
        return "production";
    }
    return null;
}

function unfoldedLayerIsPrint(layerName) {
    return layerName === "印刷" || layerName.indexOf("印刷") === 0;
}

// Identity-only hide for a clean reprint. Color and stroke width are not consulted.
function exportCleanUnfoldedPrint(documentRef, config, result) {
    restoreUnattendedArtwork(documentRef, hostState);
    var items;
    var limit;
    var index;
    var item;
    var role;
    var hidden = [];
    var hiddenRoles = [];
    var unreliable = false;
    var layerName;
    var state;
    var artboard;
    var widthPt;
    var heightPt;
    if (String(config.protocol || "") !== UNFOLDED_PROTOCOL) {
        throw new Error("unfolded protocol mismatch");
    }
    if (!config.attempt_id || String(config.attempt_id).length !== 32) {
        throw new Error("attempt_id required");
    }
    result.protocol = UNFOLDED_PROTOCOL;
    result.source_sha256 = String(config.source_sha256 || "");
    result.request_kind = "unfolded_print";
    result.attempt_id = String(config.attempt_id);
    result.close_confirmed = false;
    result.separation_method = "semantic-identity";
    writeJobProgress(config, "saving_artwork_pdf");
    items = documentRef.pageItems;
    limit = items.length;
    if (limit > 5000) {
        unreliable = true;
        limit = 5000;
    }
    for (index = 0; index < limit; index += 1) {
        item = items[index];
        role = unfoldedHelperRole(item);
        if (role !== null) {
            hidden.push(item);
            if (!unfoldedRoleListed(hiddenRoles, role)) {
                hiddenRoles.push(role);
            }
            continue;
        }
        try {
            layerName = item.layer ? String(item.layer.name || "") : "";
        } catch (layerReadError) {
            layerName = "";
            unreliable = true;
        }
        if (unfoldedLayerIsPrint(layerName) || unfoldedRoleListed(config.print_layers || [], layerName)) {
            continue;
        }
        // A filled path or a text frame can also be a production annotation.
        // Unclassified visible objects are not proof of clean artwork.
        try {
            if (!item.hidden) { unreliable = true; }
        } catch (visibilityError) {
            unreliable = true;
        }
    }
    result.hidden_roles = hiddenRoles;
    if (unreliable) {
        result.success = false;
        result.reason = "separation_unreliable";
        result.covers_blank_structure = false;
        return;
    }
    state = hideSemanticItems(hidden);
    try {
        savePdf(documentRef, config.print_pdf);
        artboard = documentRef.artboards[0].artboardRect;
        widthPt = Math.abs(artboard[2] - artboard[0]);
        heightPt = Math.abs(artboard[1] - artboard[3]);
        result.page_size_mm = [widthPt * 25.4 / 72, heightPt * 25.4 / 72];
        result.covers_blank_structure = true;
        result.success = true;
        result.reason = null;
    } catch (saveError) {
        try {
            restoreSemanticItems(state);
        } catch (restoreError) {
            throw new Error(saveError.message + " | " + restoreError.message);
        }
        throw saveError;
    }
    restoreSemanticItems(state);
}

// Native candidates share this exporter and the same post-bridge close protocol.
// All coordinates are explicit top-left PDF points, derived from the artboard.
function exportNativeText(documentRef, config, result) {
    restoreUnattendedArtwork(documentRef, hostState);
    result.protocol = "beian.illustrator.export/2";
    result.request_kind = "native_text";
    result.source_sha256 = String(config.source_sha256);
    result.extractor_version = "native-text/1";
    result.close_confirmed = false;
    result.pages = [];
    result.candidates = [];
    var boards = documentRef.artboards;
    var items = documentRef.pageItems;
    var frames = documentRef.textFrames;
    if (boards.length > 20 || frames.length > 50000 || items.length > 100000) { throw new Error("native_limit"); }
    var chars = 0, comparisons = 0;
    function intersects(a, b) { return Math.max(a[0], b[0]) < Math.min(a[2], b[2]) && Math.max(a[3], b[3]) < Math.min(a[1], b[1]); }
    function visible(item) {
        var parent = item, depth = 0;
        while (parent && parent.typename !== "Document") {
            if (++depth > 64) { return false; }
            if (parent.hidden === true || parent.visible === false || parent.clipped === true || parent.opacity < 100) { return false; }
            parent = parent.parent;
        }
        return true;
    }
    for (var p = 0; p < boards.length; p += 1) {
        var rect = boards[p].artboardRect;
        result.pages.push({page: p + 1, width: rect[2] - rect[0], height: rect[1] - rect[3], transform: [1, 0, 0, -1, -rect[0], rect[1]]});
    }
    for (var i = 0; i < frames.length; i += 1) {
        var frame = frames[i], text = String(frame.contents || ""), bounds = frame.visibleBounds;
        chars += text.length;
        if (chars > 1000000 || text.length > 8192) { throw new Error("native_limit"); }
        var safe = visible(frame), font = "", missingFont = false;
        try {
            for (var c = 0; c < frame.characters.length; c += 1) {
                var f = frame.characters[c].characterAttributes.textFont;
                if (!f || !f.name || app.textFonts.getByName(f.name).name !== f.name) { missingFont = true; }
                if (!font) { font = String(f.name); }
            }
        } catch (fontError) { missingFont = true; }
        // Unknown occlusion is not visible-text proof. Reject any overlapping
        // non-ancestor paint object, including clipping groups and placed art.
        for (var j = 0; safe && j < items.length; j += 1) {
            if (++comparisons > 2000000) { throw new Error("native_limit"); }
            var other = items[j], ancestor = frame.parent, isAncestor = false;
            while (ancestor && ancestor.typename !== "Document") { if (ancestor === other) { isAncestor = true; break; } ancestor = ancestor.parent; }
            if (other === frame || isAncestor || !visible(other)) { continue; }
            try { if (intersects(bounds, other.visibleBounds)) { safe = false; } } catch (boundsError) { safe = false; }
        }
        for (p = 0; p < boards.length; p += 1) {
            rect = boards[p].artboardRect;
            if (bounds[0] < rect[0] || bounds[2] > rect[2] || bounds[1] > rect[1] || bounds[3] < rect[3]) { continue; }
            result.candidates.push({object_id: "text-" + i, page: p + 1, text: text, bbox: [bounds[0] - rect[0], rect[1] - bounds[1], bounds[2] - rect[0], rect[1] - bounds[3]], visible: safe, font: font, font_available: !missingFont});
        }
    }
    if (result.candidates.length > 50000 || jsonStringify(result).length > 2000000) { throw new Error("native_limit"); }
    writeJobProgress(config, "saving_artwork_pdf");
    var options = new PDFSaveOptions();
    options.preserveEditability = false;
    options.acrobatLayers = false;
    options.generateThumbnails = false;
    options.viewAfterSaving = false;
    options.artboardRange = "1-" + boards.length;
    documentRef.saveAs(new File(config.print_pdf), options);
    result.success = true;
}

function withConfiguredPrintLayers(documentRef, configuredNames, callback) {
    var state = isolateConfiguredPrintLayers(documentRef, configuredNames);
    var callbackError = null;
    try {
        callback();
    } catch (error) {
        callbackError = error;
    }
    var restoreError = null;
    try {
        restorePrintLayers(state);
    } catch (error) {
        restoreError = error;
    }
    if (callbackError !== null && restoreError !== null) {
        throw new Error(callbackError.message + " | " + restoreError.message);
    }
    if (callbackError !== null) {
        throw callbackError;
    }
    if (restoreError !== null) {
        throw restoreError;
    }
}

function createIllustratorStructure(config, pageSize) {
    return {
        schema: "packaging-structure/1",
        units: "pt",
        source: {
            sha256: String(config.source_sha256).toLowerCase(),
            adapter: "illustrator-semantic/1",
            adapter_version: "1.1.0",
            document_ref: String(config.source_ai),
            coordinate_space: "artboard-top-left",
            page_size: pageSize,
            geometry: {
                coordinate_frame: "artboard-top-left",
                precision: 0.001,
                curve_tolerance: 0.25,
                curved_source_segments: 0,
                generated_line_segments: 0,
                repairs: []
            }
        },
        vertices: [],
        edges: [],
        faces: [],
        folds: [],
        root_face: null,
        validation: {status: "review_required", errors: [], warnings: []}
    };
}

var MIXED_MATCH_TOLERANCE_PT = 0.5;
var MIXED_LINE_PRECISION_PT = 0.001;
var MAX_MIXED_ITEMS = 5000;
var MAX_MIXED_POINTS = 20000;
var MAX_MIXED_MATCH_COMPARISONS = 200000;

function mixedInventoryCount(items) {
    if (!items || typeof items.length !== "number" || items.length > MAX_MIXED_ITEMS) {
        throw new Error("Incomplete mixed dieline inventory");
    }
    return items.length;
}

function hasMixedExplicitSemantics(documentRef, config) {
    var assignments = config.semantic_assignments || {};
    for (var kind in assignments) {
        if (assignments.hasOwnProperty(kind)) {
            return true;
        }
    }
    // The preview inventory can stop before reaching an explicit tag.
    var items = documentRef.pageItems;
    var count = mixedInventoryCount(items);
    for (var index = 0; index < count; index += 1) {
        var item = items[index];
        if (exactAssignment(item.note) || exactAssignment(item.name) ||
            (item.layer && exactAssignment(item.layer.name))) {
            return true;
        }
    }
    return false;
}

function isMixedStrokePath(item) {
    return item.typename === "PathItem" && !item.hidden &&
        !item.clipping && !item.guides && item.stroked && !item.filled;
}

function mixedGroupPaths(group) {
    if (group.hidden || group.clipped) {
        return null;
    }
    var items = group.pageItems;
    var count = mixedInventoryCount(items);
    var paths = [];
    for (var index = 0; index < count; index += 1) {
        if (!isMixedStrokePath(items[index]) || items[index].parent !== group) {
            return null;
        }
        paths.push(items[index]);
    }
    return paths.length ? paths : null;
}

function findMixedDielineInputs(documentRef, printNames) {
    var layers = documentRef.layers;
    var layerCount = mixedInventoryCount(layers);
    var input = null;
    var seen = [];
    for (var layerIndex = 0; layerIndex < layerCount; layerIndex += 1) {
        var layer = layers[layerIndex];
        if (!containsExactLayerName(printNames, layer.name)) {
            continue;
        }
        if (containsExactLayerName(seen, layer.name)) {
            return null;
        }
        seen.push(layer.name);
        if (!layer.visible) {
            continue;
        }
        var items = layer.pageItems;
        var itemCount = mixedInventoryCount(items);
        var siblings = [];
        var paths = null;
        for (var index = 0; index < itemCount; index += 1) {
            var item = items[index];
            if (item.parent !== layer) {
                continue;
            }
            if (item.typename === "GroupItem") {
                var groupPaths = mixedGroupPaths(item);
                if (groupPaths !== null) {
                    if (paths !== null || input !== null) {
                        return null;
                    }
                    paths = groupPaths;
                }
            } else if (isMixedStrokePath(item) && item.closed && item.pathPoints.length === 4) {
                siblings.push(item);
            }
        }
        if (paths !== null) {
            input = {paths: paths, siblings: siblings};
        }
    }
    return seen.length === printNames.length ? input : null;
}

function mixedPathPoint(raw) {
    if (!raw || typeof raw[0] !== "number" || typeof raw[1] !== "number" ||
        !isFinite(raw[0]) || !isFinite(raw[1]) ||
        Math.abs(raw[0]) > 10000000 || Math.abs(raw[1]) > 10000000) {
        throw new Error("Invalid mixed dieline point");
    }
    return [raw[0], raw[1]];
}

function readMixedDielinePath(item, artboard, budget) {
    var sourcePoints = item.pathPoints;
    var count = sourcePoints.length;
    budget.points += count;
    if (budget.points > MAX_MIXED_POINTS || count > 4096) {
        throw new Error("Mixed dieline point budget exceeded");
    }
    var path = {pathPoints: [], closed: Boolean(item.closed), hasGeometry: false, straightSegments: []};
    var index;
    for (index = 0; index < count; index += 1) {
        var point = sourcePoints[index];
        path.pathPoints.push({
            anchor: mixedPathPoint(point.anchor),
            leftDirection: mixedPathPoint(point.leftDirection),
            rightDirection: mixedPathPoint(point.rightDirection)
        });
    }
    if (count < 2) {
        return path;
    }
    var segmentCount = path.closed ? count : count - 1;
    for (index = 0; index < segmentCount; index += 1) {
        var a = path.pathPoints[index];
        var b = path.pathPoints[(index + 1) % count];
        if (hasCurve(a, b)) {
            path.hasGeometry = true;
        } else if (!samePoint(a.anchor, b.anchor)) {
            path.hasGeometry = true;
            path.straightSegments.push([
                structurePoint(a.anchor, artboard[0], artboard[1]),
                structurePoint(b.anchor, artboard[0], artboard[1])
            ]);
        }
    }
    return path;
}

function nearMixedEndpoint(a, b) {
    var dx = a[0] - b[0];
    var dy = a[1] - b[1];
    return dx * dx + dy * dy <= MIXED_MATCH_TOLERANCE_PT * MIXED_MATCH_TOLERANCE_PT;
}

function mixedLineCross(start, end, point) {
    return (end[0] - start[0]) * (point[1] - start[1]) -
        (end[1] - start[1]) * (point[0] - start[0]);
}

function isSimpleMixedQuadrilateral(segments) {
    if (segments.length !== 4) {
        return false;
    }
    var turnSum = 0;
    for (var index = 0; index < 4; index += 1) {
        var edge = segments[index];
        var turn = mixedLineCross(edge[0], edge[1], segments[(index + 1) % 4][1]);
        if (turn === 0) {
            return false;
        }
        turnSum += turn > 0 ? 1 : -1;
    }
    // A crossed loop has two turns in each direction.
    return turnSum !== 0;
}

function mixedLineSide(point, start, end, length) {
    var distance = mixedLineCross(start, end, point) / length;
    if (Math.abs(distance) <= MIXED_LINE_PRECISION_PT) {
        return 0;
    }
    return distance > 0 ? 1 : -1;
}

function mixedTabIsOutside(match, tabSegments, tabIndex, groupVertices) {
    var start = match[0];
    var end = match[1];
    var dx = end[0] - start[0];
    var dy = end[1] - start[1];
    var length = Math.sqrt(dx * dx + dy * dy);
    var first = mixedLineSide(tabSegments[(tabIndex + 2) % 4][0], start, end, length);
    var second = mixedLineSide(tabSegments[(tabIndex + 3) % 4][0], start, end, length);
    if (first === 0 || first !== second) {
        return false;
    }
    var opposite = false;
    for (var index = 0; index < groupVertices.length; index += 1) {
        var vertex = groupVertices[index];
        var side = mixedLineSide([vertex.x, vertex.y], start, end, length);
        if (side === first) {
            return false;
        }
        if (side === -first) {
            opposite = true;
        }
    }
    return opposite;
}

function matchMixedDielineTab(input, groupSegments, groupVertices, artboard, budget) {
    if (input.siblings.length * (4 * groupSegments.length + groupVertices.length) >
        MAX_MIXED_MATCH_COMPARISONS) {
        throw new Error("Mixed dieline comparison budget exceeded");
    }
    var tab = null;
    for (var index = 0; index < input.siblings.length; index += 1) {
        var item = input.siblings[index];
        var path = readMixedDielinePath(item, artboard, budget);
        var segments = path.straightSegments;
        if (!isSimpleMixedQuadrilateral(segments)) {
            continue;
        }
        var match = null;
        var matchIndex = -1;
        for (var tabIndex = 0; tabIndex < 4; tabIndex += 1) {
            var a = segments[tabIndex][0];
            var b = segments[tabIndex][1];
            for (var segmentIndex = 0; segmentIndex < groupSegments.length; segmentIndex += 1) {
                var candidate = groupSegments[segmentIndex];
                if ((nearMixedEndpoint(a, candidate[0]) && nearMixedEndpoint(b, candidate[1])) ||
                    (nearMixedEndpoint(a, candidate[1]) && nearMixedEndpoint(b, candidate[0]))) {
                    if (match !== null) {
                        return null;
                    }
                    match = candidate;
                    matchIndex = tabIndex;
                }
            }
        }
        if (match !== null && mixedTabIsOutside(match, segments, matchIndex, groupVertices)) {
            if (tab !== null) {
                return null;
            }
            tab = {item: item, path: path};
        }
    }
    return tab;
}

function buildMixedDielineProposal(input, structure, artboard) {
    var budget = {points: 0};
    var errors = [];
    var segments = [];
    var exportedItems = [];
    var index;
    for (index = 0; index < input.paths.length; index += 1) {
        var path = readMixedDielinePath(input.paths[index], artboard, budget);
        if (!path.hasGeometry) {
            continue;
        }
        var count = exportSemanticPath(path, index, "crease", structure, errors, artboard[0], artboard[1]);
        if (count === 0 || errors.length > 0) {
            return null;
        }
        exportedItems.push(input.paths[index]);
        for (var segmentIndex = 0; segmentIndex < path.straightSegments.length; segmentIndex += 1) {
            segments.push(path.straightSegments[segmentIndex]);
        }
    }
    var tab = matchMixedDielineTab(input, segments, structure.vertices, artboard, budget);
    if (tab === null ||
        exportSemanticPath(tab.path, index, "crease", structure, errors, artboard[0], artboard[1]) !== 4 ||
        errors.length > 0) {
        return null;
    }
    structure.source.adapter = "illustrator-stroke-proposal/1";
    structure.validation.errors = ["structure_proposal_requires_confirmation", "structure_face_mapping_incomplete"];
    exportedItems.push(tab.item);
    return exportedItems;
}

function saveStructureArtwork(documentRef, config, artwork, semanticItems, printPath, verifyHidden) {
    withConfiguredPrintLayers(documentRef, artwork.layers, function () {
        // Illustrator can refuse object edits on layers already excluded from the PDF.
        var hiddenItems = semanticItemsOnVisibleLayers(semanticItems);
        var checkHidden = verifyHidden || artwork.supplemented;
        for (var key in artwork.factoryExclusions) {
            var exclusions = artwork.factoryExclusions[key];
            if (!isOnHiddenLayer(exclusions[0])) {
                if (exclusions.length > MAX_STRUCTURE_PATHS) {
                    throw new Error("Cannot hide semantic object path: factory production object limit exceeded");
                }
                hiddenItems = hiddenItems.concat(exclusions);
                checkHidden = true;
            }
        }
        withHiddenSemanticItems(hiddenItems, function () {
            if (checkHidden) {
                for (var index = 0; index < hiddenItems.length; index += 1) {
                    if (hiddenItems[index].hidden !== true) {
                        throw new Error("Cannot hide semantic object path:" + index + " hidden state did not change");
                    }
                }
            }
            writeJobProgress(config, "saving_artwork_pdf");
            appendUtf8(config.debug_log, "v2 03 saving isolated artwork pdf");
            savePdf(documentRef, printPath);
        });
    });
}

function exportMixedDieline(documentRef, config, result, artboard, artwork, semanticItems, structurePath, printPath) {
    if (typeof structurePath !== "string" || !structurePath || typeof printPath !== "string" || !printPath) {
        return false;
    }
    try {
        if (hasMixedExplicitSemantics(documentRef, config)) {
            return false;
        }
        var input = findMixedDielineInputs(documentRef, normalizedPrintLayerNames(config.print_layers));
        if (input === null) {
            return false;
        }
        var structure = createIllustratorStructure(config, result.page_size_points);
        var items = buildMixedDielineProposal(input, structure, artboard);
        if (items === null) {
            return false;
        }
        saveStructureArtwork(documentRef, config, artwork, items.concat(semanticItems), printPath, true);
        writeJobProgress(config, "writing_result");
        writeUtf8(structurePath, jsonStringify(structure));
        return true;
    } catch (error) {
        appendUtf8(config.debug_log, "Optional mixed dieline export skipped: " + error.message);
        return false;
    }
}

function hasReliableDebossPlate(layer, artboard) {
    if (layer.layers && layer.layers.length > 0) {
        return false;
    }
    var candidate = {};
    var budget = {paths: 0, points: 0};
    var itemCount = 0;
    var hasFill = false;
    function collect(items, depth) {
        if (!items || depth > 32 || items.length > MAX_PROPOSAL_PREVIEW_PATHS - itemCount) {
            return false;
        }
        for (var index = 0; index < items.length; index += 1) {
            itemCount += 1;
            if (itemCount > MAX_PROPOSAL_PREVIEW_PATHS) {
                return false;
            }
            var item = items[index];
            if (item.hidden || item.opacity === 0) {
                continue;
            }
            var type = inventoryItemType(item);
            if (type === "GroupItem" || type === "CompoundPathItem") {
                var children = type === "GroupItem" ? item.pageItems : item.pathItems;
                if (!collect(children, depth + 1)) {
                    return false;
                }
            } else if (type !== "PathItem") {
                return false;
            } else if (!item.clipping && !item.guides && (item.filled || item.stroked)) {
                hasFill = hasFill || item.filled === true;
                appendProposalPreview(candidate, item, artboard[0], artboard[1], budget);
                if (candidate.preview_truncated) {
                    return false;
                }
            }
        }
        return true;
    }
    return collect(layer.pageItems, 0) && hasFill && budget.paths > 0;
}

function exportDebossPlate(documentRef, config, result, artboard) {
    var path = config.deboss_pdf;
    if (typeof path !== "string" || !/\.pdf$/i.test(path)) {
        return;
    }
    var output = null;
    var saveStarted = false;
    try {
        var layer = null;
        for (var index = 0; index < documentRef.layers.length; index += 1) {
            var current = documentRef.layers[index];
            if (isDebossPlateLayerName(current.name)) {
                if (layer !== null) {
                    return;
                }
                layer = current;
            }
        }
        if (layer === null || !hasReliableDebossPlate(layer, artboard)) {
            return;
        }
        output = new File(path);
        if (output.exists) {
            return;
        }
        withConfiguredPrintLayers(documentRef, [layer.name], function () {
            writeJobProgress(config, "saving_artwork_pdf");
            saveStarted = true;
            // Native save preserves implicit fill closure and clipping groups.
            savePdf(documentRef, path);
        });
        if (!output.exists || !(output.length > 0)) {
            throw new Error("Deboss plate PDF was not written");
        }
        writeJobProgress(config, "writing_result");
        result.deboss_pdf = path;
    } catch (error) {
        if (saveStarted) {
            try {
                if (output.exists && !output.remove()) {
                    appendUtf8(config.debug_log, "Could not remove partial deboss plate PDF");
                }
                writeJobProgress(config, "writing_result");
            } catch (cleanupError) {
                appendUtf8(config.debug_log, "Deboss plate cleanup failed: " + cleanupError.message);
            }
        }
        appendUtf8(config.debug_log, "Optional deboss plate export skipped: " + error.message);
    }
}

var configPath = PIPELINE_CONFIG_PATH;
var config = eval("(" + readUtf8(configPath) + ")");
var debugPath = config.debug_log;
var previousInteractionLevel = app.userInteractionLevel;
var documentRef = null;
var result = {
    success: false,
    source_ai: config.source_ai,
    full_pdf: config.full_pdf,
    print_pdf: config.print_pdf,
    structure_json: config.structure_json,
    layers: [],
    proposal_layer_candidates: [],
    proposal_layer_candidates_truncated: false,
    preview_plate_candidates: [],
    preview_plate_candidates_truncated: false,
    page_size_points: [],
    semantic_path_count: 0,
    semantic_edge_count: 0,
    illustrator_version: app.version,
    attempt_id: config.attempt_id || ""
};
var hostState = { liveEdit: null, restored: true };
var resultCommitted = false;

function commitResult() {
    writeUtf8(config.result_json, jsonStringify(result));
    resultCommitted = true;
}

try {
    if (!config.source_sha256 || String(config.source_sha256).length !== 64) {
        throw new Error("source_sha256 is required for semantic export");
    }
    app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
    writeJobProgress(config, "opening");
    appendUtf8(debugPath, "v2 01 opening source");
    if (config.document_already_open) {
        if (app.documents.length < 1) {
            throw new Error("Expected an externally opened document");
        }
        documentRef = app.activeDocument;
    } else {
        var sourceFile = new File(config.source_rescan === true && config.open_source_ai || config.source_ai);
        try {
            documentRef = app.open(sourceFile);
        } catch (openError) {
            if (!config.request_kind || config.request_kind === "structure") {
                result.failure_code = "illustrator_open_failed";
            }
            throw openError;
        }
    }
    hostState = applyUnattendedHost(documentRef);
    appendUtf8(
        debugPath,
        "host outline_ok=" + (hostState.outline ? "1" : "0") +
            " view=" + String(hostState.viewMode || "")
    );
    if (config.request_kind === "native_text") {
        exportNativeText(documentRef, config, result);
        commitResult();
        throw { unfoldedDone: true };
    }
    if (config.request_kind === "unfolded_print") {
        exportCleanUnfoldedPrint(documentRef, config, result);
        commitResult();
        throw { unfoldedDone: true };
    }
    writeJobProgress(config, "inventory");
    if (documentRef.artboards.length < 1) {
        throw new Error("Document has no artboard");
    }
    var artboard = documentRef.artboards[0].artboardRect;
    result.page_size_points = [
        Math.abs(artboard[2] - artboard[0]),
        Math.abs(artboard[1] - artboard[3])
    ];
    for (var layerIndex = 0; layerIndex < documentRef.layers.length; layerIndex += 1) {
        result.layers.push(documentRef.layers[layerIndex].name);
    }

    var structure = createIllustratorStructure(config, result.page_size_points);
    var semanticItems = [];
    var explicitRecords = [];
    var proposalRecords = [];
    var proposalLayerKeys = [];
    var previewPlateKeys = [];
    var proposalPreviewBudget = {paths: 0, points: 0};
    var platePreviewBudget = {paths: 0, points: 0};
    var remainderItems = [];
    var factoryPathsByLayer = {};
    var factoryExclusionsByLayer = {};
    var hasExplicitProposalLayers = Boolean(config.proposal_layers && config.proposal_layers.length);
    if (!config.proposal_layers || config.proposal_layers.length < 1) {
        var defaultKnife = uniqueFactoryKnifeLayerName(result.layers);
        if (defaultKnife !== null) {
            config.proposal_layers = [defaultKnife];
        }
    }
    var inventoryPathIndex = 0;
    var remainderLayerName = "";
    var remainderLayerCount = 0;
    function retainStructureRecord(records, record) {
        if (records.length <= MAX_STRUCTURE_PATHS) {
            records.push(record);
        }
    }
    function retainFactoryExclusion(key, item) {
        if (factoryItemVisibility(item) === false) {
            return;
        }
        var exclusions = factoryExclusionsByLayer[key] || [];
        factoryExclusionsByLayer[key] = exclusions;
        if (exclusions.length <= MAX_STRUCTURE_PATHS && findSemanticAncestor(exclusions, item) < 0) {
            exclusions.push(item);
        }
    }
    function recordInventoryProposal(item) {
        if (recordProposalLayerCandidate(
            result.proposal_layer_candidates,
            proposalLayerKeys,
            item,
            artboard[0],
            artboard[1],
            proposalPreviewBudget
        )) {
            result.proposal_layer_candidates_truncated = true;
        }
    }
    function visitInventoryItem(item) {
        var pathIndex = inventoryPathIndex;
        inventoryPathIndex += 1;
        if (item.clipping) {
            return;
        }
        var layerName = item.layer ? String(item.layer.name || "") : "";
        if (shouldSkipInventoryLayerName(layerName)) {
            return;
        }
        var assignment = assignmentOf(item, config);
        if (assignment !== null) {
            retainStructureRecord(explicitRecords, {item: item, pathIndex: pathIndex, assignment: assignment});
            return;
        }
        var isFactoryLayer = isFactoryKnifeLayerName(layerName);
        if (isFactoryLayer) {
            var productionMark = factoryProductionMark(item);
            if (productionMark !== null) {
                retainFactoryExclusion(proposalLayerKey(item.layer) || layerName, productionMark);
                return;
            }
        }
        var type = inventoryItemType(item);
        if (type && type !== "PathItem") {
            return;
        }
        var factoryPaths = null;
        if (isFactoryLayer) {
            if (item.guides || (!item.stroked && !item.filled)) {
                return;
            }
            var factoryKey = proposalLayerKey(item.layer) || layerName;
            factoryPaths = factoryPathsByLayer[factoryKey];
            if (!factoryPaths) {
                factoryPaths = {
                    fills: [],
                    selected: configuredProposalLayer(item, config),
                    hasStroke: false,
                    hasArtwork: false,
                    artworkVisibilityUnverified: false
                };
                factoryPathsByLayer[factoryKey] = factoryPaths;
            }
            if (item.filled) {
                // Legacy fill-only knife boards still need a proposal. Defer
                // fills until we know this layer does not have outlined cuts.
                if (!factoryPaths.hasArtwork) {
                    var visibility = factoryItemVisibility(item);
                    factoryPaths.hasArtwork = visibility === true;
                    if (visibility === null) {
                        factoryPaths.artworkVisibilityUnverified = true;
                    }
                }
                var fillLimit = factoryPaths.selected ? MAX_STRUCTURE_PATHS : MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER;
                if (!factoryPaths.hasStroke && factoryPaths.fills.length <= fillLimit) {
                    factoryPaths.fills.push({item: item, pathIndex: pathIndex, assignment: "crease"});
                }
                return;
            }
            if (factoryPaths.selected && proposalRecords.length > MAX_STRUCTURE_PATHS) {
                return;
            }
            var strokePoints = item.pathPoints;
            // Illustrator stray points have no segment to paint or export.
            if (!strokePoints || strokePoints.length < 2) {
                return;
            }
            if (!hasFactoryStrokeGeometry(strokePoints, item.closed)) {
                if (factoryPaths.selected) {
                    retainFactoryExclusion(factoryKey, item);
                }
                return;
            }
            factoryPaths.hasStroke = true;
            factoryPaths.fills.length = 0;
        }
        if (factoryPaths ? factoryPaths.selected : configuredProposalLayer(item, config)) {
            if (proposalRecords.length <= MAX_STRUCTURE_PATHS) {
                recordInventoryProposal(item);
                retainStructureRecord(proposalRecords, {item: item, pathIndex: pathIndex, assignment: "crease", factoryPaths: factoryPaths});
            }
            return;
        }
        if (layerName !== remainderLayerName) {
            remainderLayerName = layerName;
            remainderLayerCount = 0;
        }
        recordInventoryProposal(item);
        remainderLayerCount += 1;
        remainderItems.push({item: item, pathIndex: pathIndex});
        if (remainderLayerCount >= MAX_PROPOSAL_PREVIEW_PATHS_PER_LAYER) {
            return false;
        }
    }
    if (typeof eachInventoryPathItem === "function") {
        eachInventoryPathItem(documentRef, visitInventoryItem);
    } else {
        for (var pathIndex = 0; pathIndex < documentRef.pathItems.length; pathIndex += 1) {
            visitInventoryItem(documentRef.pathItems[pathIndex]);
        }
    }
    if (explicitRecords.length === 0) {
        for (var fillLayerKey in factoryPathsByLayer) {
            var factoryLayerPaths = factoryPathsByLayer[fillLayerKey];
            var records = factoryLayerPaths.fills;
            for (var fillIndex = 0; fillIndex < records.length; fillIndex += 1) {
                var fill = records[fillIndex];
                recordInventoryProposal(fill.item);
                if (factoryLayerPaths.selected) {
                    retainStructureRecord(proposalRecords, fill);
                }
            }
        }
    }
    for (var plateIndex = 0; plateIndex < remainderItems.length; plateIndex += 1) {
        var plateItem = remainderItems[plateIndex].item;
        if (explicitRecords.length > 0 && !isProcessPlateLayerName(plateItem.layer && plateItem.layer.name)) {
            continue;
        }
        if (recordPreviewPlateCandidate(
            result.preview_plate_candidates,
            previewPlateKeys,
            proposalLayerKeys,
            plateItem,
            artboard[0],
            artboard[1],
            platePreviewBudget
        )) {
            result.preview_plate_candidates_truncated = true;
            break;
        }
    }
    if (explicitRecords.length > 0) {
        // Exact object semantics always win as one indivisible structure input.
        // Do not offer a layer fallback that this export deliberately ignored.
        result.proposal_layer_candidates = [];
        result.proposal_layer_candidates_truncated = false;
    }
    var chosenRecords = explicitRecords.length > 0 ? explicitRecords : proposalRecords;
    var proposalMode = explicitRecords.length === 0 && proposalRecords.length > 0;
    if (proposalMode) {
        structure.source.adapter = "illustrator-stroke-proposal/1";
        structure.source.adapter_version = "1.2.0";
        uniquePush(structure.validation.errors, "structure_proposal_requires_confirmation");
    }
    if (chosenRecords.length > MAX_STRUCTURE_PATHS) {
        uniquePush(structure.validation.errors, "structure_limit_exceeded");
    }
    for (var recordIndex = 0; recordIndex < chosenRecords.length && !hasFatalStructureError(structure.validation.errors); recordIndex += 1) {
        var record = chosenRecords[recordIndex];
        semanticItems.push(record.item);
        result.semantic_path_count += 1;
        if (record.assignment === "ignore") {
            continue;
        }
        var edgeCount = exportSemanticPath(
            record.item,
            record.pathIndex,
            record.assignment,
            structure,
            structure.validation.errors,
            artboard[0],
            artboard[1]
        );
        result.semantic_edge_count += edgeCount;
        if (edgeCount > 0 && record.factoryPaths) {
            record.factoryPaths.hasExportedStroke = true;
        }
    }
    result.proposal_mode = proposalMode;
    result.proposal_path_count = proposalRecords.length;
    if (result.semantic_edge_count === 0) {
        uniquePush(structure.validation.errors, "structure_semantics_missing");
    }
    uniquePush(structure.validation.errors, "structure_face_mapping_incomplete");

    restoreUnattendedArtwork(documentRef, hostState);
    var artwork = {layers: config.print_layers, factoryExclusions: factoryExclusionsByLayer, supplemented: false};
    var printLayers = config.print_layers;
    if (proposalMode && !hasFatalStructureError(structure.validation.errors) &&
        printLayers instanceof Array && printLayers.length === 1 && printLayers[0] === "印刷" &&
        containsExactLayerName(result.layers, "印刷")) {
        var printKnife = uniqueFactoryKnifeLayerName(result.layers);
        if (isFactoryKnifeLayerName(printKnife)) {
            for (var printIndex = 0; printIndex < documentRef.layers.length; printIndex += 1) {
                var knifeLayer = documentRef.layers[printIndex];
                if (knifeLayer.name !== printKnife || !knifeLayer.visible ||
                    (knifeLayer.layers && knifeLayer.layers.length > 0)) {
                    continue;
                }
                var layerPaths = factoryPathsByLayer[proposalLayerKey(knifeLayer) || printKnife];
                if (layerPaths && layerPaths.hasExportedStroke && !layerPaths.hasArtwork &&
                    layerPaths.artworkVisibilityUnverified) {
                    throw new Error("Cannot hide semantic object path: factory artwork visibility not verified");
                }
                if (layerPaths && layerPaths.hasExportedStroke && layerPaths.hasArtwork) {
                    // Reveal the original layer in place to preserve z-order.
                    // The same structural strokes are removed from the PDF below.
                    artwork.layers = printLayers.concat(printKnife);
                    artwork.supplemented = true;
                    break;
                }
            }
        }
    }
    if (config.mixed_dieline_only === true) {
        result.mixed_dieline_found = !hasExplicitProposalLayers && explicitRecords.length === 0 &&
            !hasFatalStructureError(structure.validation.errors) && !result.proposal_layer_candidates_truncated &&
            proposalPreviewBudget.paths < MAX_PROPOSAL_PREVIEW_PATHS &&
            exportMixedDieline(documentRef, config, result, artboard, artwork, semanticItems, config.structure_json, config.print_pdf);
        result.success = true;
        commitResult();
        throw {unfoldedDone: true};
    }
    writeJobProgress(config, "saving_full_pdf");
    appendUtf8(debugPath, "v2 02 saving full pdf");
    savePdf(documentRef, config.full_pdf);
    saveStructureArtwork(documentRef, config, artwork, semanticItems, config.print_pdf, false);
    writeJobProgress(config, "writing_result");
    writeUtf8(config.structure_json, jsonStringify(structure));
    result.semantic_errors = structure.validation.errors;
    if (config.source_rescan !== true && !hasExplicitProposalLayers && explicitRecords.length === 0 && result.semantic_edge_count === 0 &&
        exportMixedDieline(documentRef, config, result, artboard, artwork, semanticItems, config.mixed_structure_json, config.mixed_print_pdf)) {
        result.mixed_structure_json = config.mixed_structure_json;
        result.mixed_print_pdf = config.mixed_print_pdf;
    }
    exportDebossPlate(documentRef, config, result, artboard);
    result.success = true;
    commitResult();
} catch (error) {
    if (!(error && error.unfoldedDone === true)) {
        appendUtf8(debugPath, "V2 ERROR " + error.message);
        result.error = error.message;
        result.error_line = error.line || null;
        try {
            commitResult();
        } catch (resultError) {
            appendUtf8(debugPath, "V2 ERROR result " + resultError.message);
        }
    }
} finally {
    writeJobProgress(config, "closing");
    if (documentRef !== null) {
        try {
            prepareUnattendedClose(documentRef, hostState);
        } catch (closePrepError) {
            result.close_prep_error = closePrepError.message;
        }
        try {
            documentRef.close(SaveOptions.DONOTSAVECHANGES);
        } catch (closeError) {
            result.close_error = closeError.message;
        }
    }
    try {
        restoreUnattendedHost(hostState);
    } catch (hostRestoreError) {
        result.host_restore_error = hostRestoreError.message;
    }
    app.userInteractionLevel = previousInteractionLevel;
    if (!resultCommitted || result.close_error || result.close_prep_error || result.host_restore_error) {
        try {
            commitResult();
        } catch (finalResultError) {
            appendUtf8(debugPath, "V2 ERROR final result " + finalResultError.message);
        }
    }
}

jsonStringify(result);
