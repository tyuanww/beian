export function uniqueNetResolution(sourceHash: string) {
  const faces = Array.from({ length: 7 }, (_, index) => ({
    id: `proposal-face-${String(index + 1).padStart(4, "0")}`,
    bounds_mm: [index * 30, 0, index * 30 + 30, 50],
    centroid_mm: [index * 30 + 15, 25],
    size_mm: [30, 50],
    points_mm: [
      [index * 30, 0],
      [index * 30 + 30, 0],
      [index * 30 + 30, 50],
      [index * 30, 50],
    ],
    rectangular: true,
  }));
  const structureHash = `sha256:${"b".repeat(64)}`;
  return {
    structure: { structure_hash: structureHash, source: { page_size: [210, 297], sha256: sourceHash } },
    topology: {
      face_proposal: faces,
      net_proposals: [{
        schema: "box-net-proposal/3",
        structure_hash: structureHash,
        id: "box-net-0123456789abcdef",
        face_ids: faces.map((face) => face.id),
        body_face_ids: faces.slice(0, 4).map((face) => face.id),
        cap_face_ids: [faces[4].id, faces[6].id],
        strip_axis: "x",
        bounds_mm: [0, 0, 180, 50],
        dimensions_mm: { width: 30, depth: 20, height: 50 },
        valid_anchors: [{
          front_face_id: faces[1].id,
          quarter_turns: [0, 2],
          preferred_quarter_turns: 0,
        }],
        closure_assemblies: [
          {
            primary_face_id: faces[4].id,
            side: -1,
            extent: "full",
            closure_kind: "assembly",
            coverage_ratio: 1,
            members: [
              {
                face_id: faces[4].id,
                attached_body_face_id: faces[0].id,
                extent: "partial",
                coverage_ratio: 0.5,
              },
              {
                face_id: faces[5].id,
                attached_body_face_id: faces[2].id,
                extent: "partial",
                coverage_ratio: 0.5,
              },
            ],
          },
          {
            primary_face_id: faces[6].id,
            side: 1,
            extent: "full",
            closure_kind: "full",
            coverage_ratio: 1,
            members: [{
              face_id: faces[6].id,
              attached_body_face_id: faces[0].id,
              extent: "full",
              coverage_ratio: 1,
            }],
          },
        ],
      }],
    },
  };
}
