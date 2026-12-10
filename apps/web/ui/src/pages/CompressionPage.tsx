import { useEffect, useRef, useState, type RefObject } from "react";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "../ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription } from "../ui/empty";
import { Input } from "../ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Alert, Badge, Button, Dialog, LinkButton, UploadProgress as UploadProgressBar } from "./compressionUi";
import { api, UploadPausedError, type PendingUploadReceipt, type UploadProgress } from "../api";
import type { CompressionBatch, CompressionFile, CompressionFilingMode, PdfCompressionLevel } from "../batchTypes";
import { DEFAULT_PDF_COMPRESSION_LEVEL, samePdfCompressionProfile } from "../../../server/src/compressionLevels.js";
import { CompressionStrength } from "./CompressionStrength";
import { customerCopy } from "./customerCopy";
import { COMPRESSION_STATUS_LABEL, creatorLabel, UPLOAD_WAITING_COPY } from "../copy/labels";
import { bytesTooLarge, uploadTooLargeText } from "../uploadLimit";

export const compressionStatus: Record<string, string> = {
  queued: "排队中", running: "处理中", succeeded: "已完成", passthrough: COMPRESSION_STATUS_LABEL.passthrough,
  unmet_target: COMPRESSION_STATUS_LABEL.unmet_target, unsupported: "不支持", failed: "处理失败", done: "已完成", partial: "部分完成",
};
export function displayBytes(bytes: number | null) {
  if (bytes === null) return "—";
  return bytes < 1_000_000 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1_000_000).toFixed(2)} MB`;
}
export function validateCompressionFiles(files: readonly File[]): string | null {
  if (files.length < 1 || files.length > 20) return "每批请选择 1–20 个文件。";
  if (files.some(file => !/\.(pdf|jpe?g|png|webp)$/i.test(file.name))) return "支持 PDF、JPG、PNG 和 WebP。";
  if (files.some(file => file.size <= 0)) return "文件不能为空。";
  // 和其他上传入口同一个上限（uploadLimitBytes(me)）和同一句文案。
  if (bytesTooLarge(...files.map(file => file.size))) return uploadTooLargeText();
  return null;
}
type DownloadableFile = CompressionFile & { key: string };
function ready(file: CompressionFile): file is DownloadableFile {
  return (file.status === "succeeded" || file.status === "passthrough") && typeof file.key === "string" && file.key.length > 0;
}
const inProgress = (status: string) => status === "queued" || status === "running";
const fileUrl = (id: string, key: string) => `/api/compressions/${id}/files/${encodeURIComponent(key)}`;
const downloadLabel = (file: CompressionFile) => file.output_variant === "filing" ? "下载备案版" : "下载";

type Props = { id: string | null; receiptId?: string | null; owner: string; canCreate: boolean; canExport: boolean; canAdmin: boolean;
  onOpen: (id: string) => void; onBack: () => void; onHistory: () => void };

export function CompressionPage(props: Props) {
  return props.id ? <CompressionDetail key={`${props.owner}:${props.id}`} {...props} id={props.id} />
    : <CompressionNew key={`${props.owner}:${props.receiptId || "new"}`} {...props} />;
}

function UnreadableRecovery({ canAdmin }: { canAdmin: boolean }) {
  const [ids, setIds] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!canAdmin) return;
    let alive = true;
    void api.compressions().then(result => {
      if (alive) setIds(result.unreadable_ids || []);
    }).catch(() => { /* the normal page remains usable if the recovery probe fails */ });
    return () => { alive = false; };
  }, [canAdmin]);
  if (!canAdmin || ids.length === 0) return null;
  async function quarantine(id: string) {
    if (busy) return;
    setBusy(id); setError(null);
    try {
      await api.deleteCompression(id);
      setIds(current => current.filter(item => item !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "隔离损坏记录失败");
    } finally { setBusy(null); }
  }
  return <Alert tone="warning" title="有异常记录需要处理">
    <div className="compression-actions">
      {ids.map(id => <span key={id} className="compression-recovery-item">
        <code>{id}</code>
        <Button compact busy={busy === id} onClick={() => void quarantine(id)}>移除记录</Button>
      </span>)}
    </div>
    {error ? <p role="alert">{error}</p> : null}
  </Alert>;
}

function CompressionNew({ canCreate, canAdmin, receiptId, onOpen, onHistory }: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("");
  const [manualAvailable, setManualAvailable] = useState(false);
  const [manual, setManual] = useState(false);
  const [level, setLevel] = useState<PdfCompressionLevel>(DEFAULT_PDF_COMPRESSION_LEVEL);
  const [pending, setPending] = useState<PendingUploadReceipt[]>([]);
  const [receipt, setReceipt] = useState<PendingUploadReceipt | null>(null);
  const [readyReceipt, setReadyReceipt] = useState<string | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const clientId = useRef<string>(crypto.randomUUID());
  const alive = useRef(true);
  const waiting = busy && progress?.phase === "waiting";
  const selectedFiles = files.length ? files : receipt?.files ?? [];
  const hasPdf = selectedFiles.some(file => /\.pdf$/i.test(file.name));
  const canAdjust = manualAvailable && hasPdf;
  useEffect(() => {
    if (!canCreate) return;
    const abort = new AbortController();
    void api.compressionOptions(abort.signal).then(options => {
      if (!abort.signal.aborted) setManualAvailable(options.manual_pdf_available);
    }).catch(() => {
      if (!abort.signal.aborted) setManualAvailable(false);
    });
    return () => abort.abort();
  }, [canCreate]);
  useEffect(() => {
    alive.current = true;
    if (canCreate) void api.uploads().then(rows => {
      if (!alive.current) return;
      const list = rows.filter(row => row.kind === "compression");
      setPending(list);
      const selected = list.find(row => row.id === receiptId);
      if (selected) chooseReceipt(selected);
    }).catch(err => { if (alive.current) setError(err instanceof Error ? err.message : "未能读取待上传文件"); });
    return () => { alive.current = false; controller.current?.abort(); };
  }, [canCreate, receiptId]);
  function chooseReceipt(row: PendingUploadReceipt) {
    setManual(false);
    setReceipt(row); setFiles([]); setReadyReceipt(row.phase === "ready" ? row.id : null); setError(null);
    setProgress(null);
    clientId.current = row.client_upload_id || crypto.randomUUID();
  }
  function selectFiles(next: File[]) {
    const invalid = validateCompressionFiles(next);
    if (invalid) { setError(invalid); return; }
    if (receipt && (next.length !== receipt.files.length || next.some((file, i) => file.name !== receipt.files[i].name || file.size !== receipt.files[i].bytes))) {
      setError("请选择同一批文件，或新建压缩。"); return;
    }
    setFiles(next); setError(null); setProgress(null);
    if (!receipt) { clientId.current = crypto.randomUUID(); setReadyReceipt(null); }
  }
  async function start() {
    if (busy || !canCreate) return;
    setBusy(true); setError(null);
    setProgress((current) => current && { ...current, phase: "uploading" });
    const uploadController = new AbortController();
    controller.current = uploadController;
    try {
      let id = readyReceipt;
      if (!id) {
        const invalid = validateCompressionFiles(files);
        if (invalid) throw new Error(invalid);
        const form = new FormData();
        form.set("purpose", "compression"); form.set("client_upload_id", clientId.current);
        files.forEach((file, i) => form.set(`asset${i + 1}`, file));
        const upload = await api.stageUpload(form, event => { if (alive.current) setProgress(event); }, uploadController.signal);
        if (uploadController.signal.aborted) return;
        id = upload.receipt;
        if (alive.current) setReadyReceipt(id);
      }
      if (!alive.current) return;
      const batch = await api.startCompression(id, title.trim() || undefined, canAdjust && manual ? level : undefined);
      if (alive.current) onOpen(batch.id);
    } catch (err) {
      if (alive.current) setError(err instanceof UploadPausedError ? `${err.message} 请点击“继续压缩”。` : err instanceof Error ? err.message : "未能开始压缩，请重试。");
    } finally { if (alive.current) setBusy(false); }
  }
  const uploadDisabled = busy || !canCreate || Boolean(readyReceipt);
  const mainAction = waiting ? UPLOAD_WAITING_COPY.label : readyReceipt ? "开始压缩" :
    error && files.length ? "继续压缩" : "上传并压缩";
  return <section className="compression-page">
    <header className="page-head">
      <div><h1 className="page-title">压缩文件</h1><p className="page-lead">图片和 PDF 一起压缩，结果保存在历史。</p></div>
      <Button onClick={onHistory}>看历史</Button>
    </header>
    <UnreadableRecovery canAdmin={canAdmin} />
    {error ? <Alert tone="error" title={error} /> : null}
    <Card>
      <CardContent className="compression-stack">
        <label className="compression-field">
          <span>批次名</span>
          <Input value={title} maxLength={120} disabled={busy}
            onChange={event => setTitle(event.target.value)} placeholder="例如：海葡萄冰冰贴" />
        </label>
        <label className="compression-drop" data-disabled={uploadDisabled || undefined}
          onDragOver={event => event.preventDefault()} onDrop={event => {
            event.preventDefault();
            if (!uploadDisabled) selectFiles(Array.from(event.dataTransfer.files));
          }}>
          <img src="/brand/ui/well-pdf.svg" alt="" width="40" height="40" />
          <strong>{readyReceipt ? "上传完成，可以开始压缩。" : receipt ? "重新选择文件" : "拖入或选择文件"}</strong>
          <span>PDF、JPG、PNG、WebP，最多 20 个</span>
          <Input aria-label="选择压缩文件" type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp" disabled={uploadDisabled}
            onChange={event => selectFiles(Array.from(event.target.files || []))} />
        </label>
        {selectedFiles.length ? <ul className="compression-file-list">
          {selectedFiles.map((file, i) => <li key={i}><span>{file.name}</span><span>{displayBytes("size" in file ? file.size : file.bytes)}</span></li>)}
        </ul> : null}
        {waiting ? <p className="page-lead" role="status">{UPLOAD_WAITING_COPY.label}，{UPLOAD_WAITING_COPY.detail}</p> : null}
        {progress ? <UploadProgressBar percent={progress.pct} failed={Boolean(error)} /> : null}
        {!selectedFiles.length || hasPdf ? <Collapsible open={canAdjust && manual} onOpenChange={setManual} disabled={busy} className="compression-options">
          <div className="compression-options-head">
            <div>
              <strong>PDF 压缩</strong>
              <p className="page-lead">目标小于 10 MB · {canAdjust && manual ? "手动" : "自动"}</p>
            </div>
            {canAdjust ? <CollapsibleTrigger asChild>
              <Button compact>{manual ? "切回自动压缩" : "手动调节"}</Button>
            </CollapsibleTrigger> : null}
          </div>
          <CollapsibleContent><CompressionStrength value={level} onChange={setLevel} disabled={busy} /></CollapsibleContent>
        </Collapsible> : null}
      </CardContent>
      <CardFooter className="compression-actions">
        <Button variant="default" busy={busy} disabled={!canCreate || (!readyReceipt && !files.length)} onClick={() => void start()}>
          {mainAction}
        </Button>
        {waiting ? <Button onClick={() => controller.current?.abort()}>取消等待</Button> : null}
        {(receipt || readyReceipt) && !busy ? <Button onClick={() => {
          setReceipt(null);
          setReadyReceipt(null);
          setFiles([]);
          setError(null);
          setProgress(null);
          clientId.current = crypto.randomUUID();
          setManual(false);
        }}>新建压缩</Button> : null}
      </CardFooter>
    </Card>
    {pending.length ? <Card>
      <CardHeader><CardTitle role="heading" aria-level={2}>待处理文件</CardTitle></CardHeader>
      <CardContent><ul className="compression-file-list compression-pending">
        {pending.map(row => <li key={row.id}>
          <span>{row.files[0]?.name} · {row.files.length} 个文件</span>
          <Button compact disabled={busy} onClick={() => chooseReceipt(row)}>{row.phase === "ready" ? "继续压缩" : "继续上传"}</Button>
        </li>)}
      </ul></CardContent>
    </Card> : null}
  </section>;
}

function CompressionDetail({ id, canCreate, canExport, canAdmin, onBack, onHistory }: Props & { id: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const dialogOpener = useRef<HTMLButtonElement | null>(null);
  const [batch, setBatch] = useState<CompressionBatch | null>(null);
  const [adjustFile, setAdjustFile] = useState<CompressionFile | null>(null);
  const [level, setLevel] = useState<PdfCompressionLevel>(DEFAULT_PDF_COMPRESSION_LEVEL);
  const [preview, setPreview] = useState<DownloadableFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const abort = new AbortController();
    async function load() {
      try {
        const next = await api.compression(id, abort.signal);
        if (stopped) return;
        setBatch(next); setError(null);
        if (next.status === "queued" || next.status === "running") timer = setTimeout(load, 2500);
      } catch (err) { if (!stopped) { setError(customerCopy(err instanceof Error ? err.message : "") || "详情加载失败，请重试。"); timer = setTimeout(load, 5000); } }
    }
    void load();
    return () => { stopped = true; abort.abort(); clearTimeout(timer); };
  }, [id, reload]);
  const active = Boolean(batch && inProgress(batch.status));
  const available = batch?.files.filter(ready).length ?? 0;
  const processing = batch?.files.filter(file => inProgress(file.status)).length ?? 0;
  const unsuccessful = (batch?.files.length ?? 0) - available - processing;
  const zip = canExport && !active && available > 0 ? `/api/compressions/${id}/zip` : undefined;

  async function retry(ids: string[], mode?: CompressionFilingMode, pdfLevel?: PdfCompressionLevel) {
    if (!batch || busy || active) return;
    setBusy(true);
    setRetryError(null);
    try {
      setBatch(await api.retryCompression(id, batch.revision, ids, mode, pdfLevel));
      setAdjustFile(null);
    } catch (err) {
      setRetryError(customerCopy(err instanceof Error ? err.message : "") || "重试失败");
    } finally {
      setReload(value => value + 1);
      setBusy(false);
    }
  }

  return <section className="compression-page">
    <header className="page-head">
      <div>
        <h1 className="page-title" ref={heading} tabIndex={-1}>{batch?.title || "压缩详情"}</h1>
        <p className="page-lead">{batch
          ? `${batch.files.length} 个文件 · ${new Date(batch.created_at).toLocaleString("zh-CN", { hour12: false })} · ${creatorLabel(batch.owner)}`
          : "正在加载…"}</p>
      </div>
      <div className="compression-actions"><Button onClick={onBack}>新建压缩</Button><Button onClick={onHistory}>历史</Button></div>
    </header>
    <UnreadableRecovery canAdmin={canAdmin} />
    {error ? <Alert tone="error" title={error} action={<Button onClick={() => setReload(value => value + 1)}>刷新</Button>} /> : null}
    {retryError && !adjustFile ? <Alert tone="error" title={retryError} /> : null}
    {batch ? <Card>
      <CardHeader className="compression-result-head">
        <div>
          <div className="compression-summary">
            <Badge tone={statusTone(batch.status)}>{compressionStatus[batch.status]}</Badge>
            <div className="compression-summary-counts">
              <span>可下载 {available}</span>
              <span>处理中 {processing}</span>
              <span>失败 {unsuccessful}</span>
            </div>
          </div>
          <p className="page-lead">{active ? `前面还有 ${batch.queue_ahead} 批，可离开页面。` : "下载前请查看文字、公章和页面。"}</p>
        </div>
        <div className="compression-actions">
          <Button disabled={!canCreate || active || !batch.files.some(file => file.can_retry)} busy={busy}
            onClick={() => void retry(batch.files.filter(file => file.can_retry).map(file => file.id))}>重试失败项</Button>
          {zip ? <LinkButton variant="default" href={zip} label="下载结果 ZIP">下载 ZIP</LinkButton>
            : <Button variant="default" aria-label="下载结果 ZIP" disabled>下载 ZIP</Button>}
        </div>
      </CardHeader>
      {batch.files.length ? <Table aria-label="压缩结果" role="table">
          <TableHeader role="rowgroup">
            <TableRow role="row">
              {["文件", "原大小", "新大小", "状态", "操作"].map(label =>
                <TableHead key={label} scope="col" role="columnheader">{label}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody role="rowgroup">
            {batch.files.map(file => <TableRow key={file.id} role="row">
              <TableCell data-field="file" role="cell">
                <strong className="compression-filename">{file.name}</strong>
                <small>{file.media_type === "application/pdf"
                  ? `目标小于 10 MB${file.pdf_level === undefined ? "" : ` · 第 ${file.pdf_level} 档`}`
                  : "压缩图片"}</small>
              </TableCell>
              <TableCell data-field="size" role="cell">
                <span className="compression-mobile-label" aria-hidden="true">原大小</span>
                {displayBytes(file.input_bytes)}
              </TableCell>
              <TableCell data-field="size" role="cell">
                <span className="compression-mobile-label" aria-hidden="true">新大小</span>
                <CompressionSize file={file} />
              </TableCell>
              <TableCell data-field="status" role="cell">
                <Badge tone={statusTone(file.status)}>{compressionStatus[file.status]}</Badge>
                {file.message ? <small>{customerCopy(file.message)}</small> : null}
                {canCreate && file.filing_action === "generate" ? <small>备案版会移除 Illustrator 编辑数据，保留原稿。</small> : null}
              </TableCell>
              <TableCell data-field="actions" role="cell">
                <div className="compression-actions">
                  {ready(file) && canExport ? <>
                    <Button compact onClick={event => {
                      dialogOpener.current = event.currentTarget;
                      setPreview(file);
                    }}>预览</Button>
                    <LinkButton compact href={fileUrl(id, file.key)}>{downloadLabel(file)}</LinkButton>
                  </> : null}
                  {file.can_adjust_pdf && canCreate ? <Button compact disabled={active || busy} onClick={event => {
                    dialogOpener.current = event.currentTarget;
                    setRetryError(null);
                    setAdjustFile(file);
                    setLevel(file.pdf_level ?? DEFAULT_PDF_COMPRESSION_LEVEL);
                  }}>调力度重压</Button> : null}
                  {file.can_retry && canCreate ? <Button compact disabled={active || busy} onClick={() => void retry([file.id])}>重试</Button> : null}
                  {file.filing_action && canCreate ? <Button compact disabled={active || busy}
                    onClick={() => void retry([file.id], file.filing_action === "generate" ? "filing" : "check_filing")}>
                    {file.filing_action === "generate" ? "生成备案版 PDF" : "检查能否生成备案版"}
                  </Button> : null}
                </div>
              </TableCell>
            </TableRow>)}
          </TableBody>
      </Table> : <Empty><EmptyDescription>暂无文件</EmptyDescription></Empty>}
    </Card> : null}
    {adjustFile ? <Dialog title="调力度重压" description="将从原稿重新压缩，目标小于 10 MB。"
      onClose={() => setAdjustFile(null)} opener={dialogOpener} fallbackFocus={heading}
      footer={<>
        <Button onClick={() => setAdjustFile(null)}>取消</Button>
        <Button variant="default" busy={busy} disabled={active || samePdfCompressionProfile(adjustFile.pdf_level, level)}
          onClick={() => void retry([adjustFile.id], undefined, level)}>重新压缩</Button>
      </>}>
      <CompressionStrength value={level} onChange={setLevel} disabled={busy} />
      {samePdfCompressionProfile(adjustFile.pdf_level, level) ? <p className="page-lead">请选择与上次力度不同的档位。</p> : null}
      {retryError ? <Alert tone="error" title={retryError} /> : null}
    </Dialog> : null}
    {preview ? <ResultPreview id={id} file={preview} onClose={() => setPreview(null)} opener={dialogOpener} fallbackFocus={heading} /> : null}
  </section>;
}

function statusTone(status: CompressionBatch["status"] | CompressionFile["status"]) {
  if (inProgress(status)) return "active";
  if (status === "done" || status === "succeeded" || status === "passthrough") return "success";
  return status === "failed" ? "error" : "warning";
}

function CompressionSize({ file }: { file: CompressionFile }) {
  if (file.output_bytes !== null) {
    const saving = Math.max(0, 1 - file.output_bytes / file.input_bytes);
    return <><span>{displayBytes(file.output_bytes)}</span><small>节省 {(saving * 100).toFixed(1)}%</small></>;
  }
  return <>
    <span>{inProgress(file.status) ? "等待处理" : "未生成"}</span>
    {file.smallest_candidate_bytes !== undefined ? <small>最小候选 {displayBytes(file.smallest_candidate_bytes)}</small> : null}
  </>;
}

function ResultPreview({ id, file, onClose, opener, fallbackFocus }: {
  id: string;
  file: DownloadableFile;
  onClose: () => void;
  opener: RefObject<HTMLButtonElement>;
  fallbackFocus: RefObject<HTMLHeadingElement>;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    void fetch(fileUrl(id, file.key), { credentials: "same-origin", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("预览文件读取失败，请重试。");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      if (!["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(blob.type) || blob.size > 128 * 1024 * 1024) throw new Error("无法预览此文件，请下载后查看。");
      objectUrl = URL.createObjectURL(blob); setUrl(objectUrl);
    }).catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "预览加载失败"); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [id, file.key]);
  return <Dialog title={file.name} description="请查看文字、公章和页面。" wide
    onClose={onClose} opener={opener} fallbackFocus={fallbackFocus}
    footer={<LinkButton variant="default" href={fileUrl(id, file.key)}>{downloadLabel(file)}</LinkButton>}>
    {error ? <Alert tone="error" title={error} /> : url ? file.media_type === "application/pdf"
      ? <iframe className="result-preview" title="压缩结果预览" src={url} />
      : <img className="result-preview" alt="压缩结果" src={url} />
      : <Empty role="status"><EmptyDescription>正在加载预览…</EmptyDescription></Empty>}
  </Dialog>;
}
