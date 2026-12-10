export type PdfCompressionLevel = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export const DEFAULT_PDF_COMPRESSION_LEVEL: PdfCompressionLevel = 5;

export function isPdfCompressionLevel(value: unknown): value is PdfCompressionLevel {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 9;
}

// Stirling PDF v3.5.0 uses the same lossless profile for levels 1–3.
export const PDF_COMPRESSION_IMAGE_OPTIONS: Record<PdfCompressionLevel, readonly [dpi: number, quality: string] | null> = {
  1: null, 2: null, 3: null, 4: [200, "0.80"], 5: [150, "0.70"], 6: [150, "0.60"],
  7: [120, "0.50"], 8: [96, "0.40"], 9: [72, "0.30"],
};

export function samePdfCompressionProfile(previous: PdfCompressionLevel | undefined, next: PdfCompressionLevel): boolean {
  if (previous === undefined) return false;
  const before = PDF_COMPRESSION_IMAGE_OPTIONS[previous];
  const after = PDF_COMPRESSION_IMAGE_OPTIONS[next];
  return before?.[0] === after?.[0] && before?.[1] === after?.[1];
}
