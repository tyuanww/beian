import { useId } from "react";
import { Slider } from "../ui/slider";
import { isPdfCompressionLevel, type PdfCompressionLevel } from "../../../server/src/compressionLevels.js";

type Props = {
  disabled?: boolean;
  value: PdfCompressionLevel;
  onChange: (value: PdfCompressionLevel) => void;
};

export function CompressionStrength({ disabled, value, onChange }: Props) {
  const label = useId();
  return <div className="compression-strength">
    <div className="compression-strength-label">
      <span id={label}>压缩力度</span>
      <span>{value} / 9</span>
    </div>
    <Slider
      min={1}
      max={9}
      step={1}
      value={[value]}
      disabled={disabled}
      onValueChange={([next]) => { if (isPdfCompressionLevel(next)) onChange(next); }}
      thumbProps={{ "aria-labelledby": label, "aria-valuetext": `第 ${value} 档` }}
    />
    <div className="compression-strength-label compression-strength-scale">
      <span>1–3 档为同一无损力度</span>
      <span>文件更小</span>
    </div>
  </div>;
}
