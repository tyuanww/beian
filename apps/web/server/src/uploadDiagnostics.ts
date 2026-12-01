import { createHash, randomUUID } from "node:crypto";
import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import { createMiddleware } from "hono/factory";

type UploadStage = "session" | "chunk" | "complete";
type Outgoing = (HttpBindings | Http2Bindings)["outgoing"];
type UploadOccupancy = () => { active: number; waiting: number };
type Transport = { state: "finish" | "close" | "handler"; elapsedMs: number };

export type UploadTrace = {
  bindSession(id: string): void;
  receiving(): void;
  received(bytes: number): void;
  confirmed(bytes: number | undefined): void;
};

type UploadDiagnosticEnv = {
  Bindings: HttpBindings | Http2Bindings;
  Variables: { session: unknown; uploadTrace: UploadTrace };
};

function diagnosticRef(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

function validHeader(value: string | undefined, pattern: RegExp): string | null {
  return value && pattern.test(value) ? value : null;
}

function safeOffset(value: string | undefined): number | null {
  if (!value || !/^\d{1,10}$/.test(value)) return null;
  return Number(value);
}

function transportEnd(outgoing: Outgoing, elapsed: () => number): Promise<Transport> {
  return new Promise(resolve => {
    const onFinish = () => settle("finish");
    const onClose = () => settle("close");
    const settle = (state: "finish" | "close") => {
      outgoing.off("finish", onFinish);
      outgoing.off("close", onClose);
      outgoing.off("error", onClose);
      resolve({ state, elapsedMs: elapsed() });
    };
    if (outgoing.writableFinished) return onFinish();
    if (outgoing.destroyed) return onClose();
    outgoing.once("finish", onFinish);
    outgoing.once("close", onClose);
    outgoing.once("error", onClose);
  });
}

function uploadErrorCode(error: Error | undefined): string | null {
  return error && "code" in error && typeof error.code === "string"
    ? validHeader(error.code, /^upload_[a-z_]{1,48}$/)
    : null;
}

export function observeUpload(stage: UploadStage, occupancy: UploadOccupancy) {
  return createMiddleware<UploadDiagnosticEnv>(async (c, next) => {
    if (!c.get("session")) return next();

    const startedAt = new Date().toISOString();
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const transport = c.env?.outgoing ? transportEnd(c.env.outgoing, elapsed) : undefined;
    const requestId = validHeader(c.req.header("x-upload-request-id"), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
      ?? randomUUID();
    const ray = validHeader(c.req.header("cf-ray"), /^[a-f0-9]{16,32}(?:-[a-z]{3,5})?$/i);
    const offset = safeOffset(c.req.header("x-upload-offset"));
    const routeSession = validHeader(c.req.param("id"), /^[a-f0-9]{12}$/);
    let uploadRef = routeSession ? diagnosticRef(routeSession) : null;
    let receiveStart: number | null = null;
    let receiveEnd: number | null = null;
    let confirmEnd: number | null = null;
    let receivedBytes: number | null = null;
    let confirmedBytes: number | null = null;

    c.set("uploadTrace", {
      bindSession(id) { uploadRef = diagnosticRef(id); },
      receiving() { receiveStart = elapsed(); },
      received(bytes) {
        receivedBytes = bytes;
        receiveEnd = elapsed();
      },
      confirmed(bytes) {
        confirmedBytes = bytes ?? null;
        confirmEnd = elapsed();
      },
    });
    c.header("X-Upload-Request-Id", requestId);
    await next();

    const handlerEnd = elapsed();
    const status = c.res.status;
    const code = uploadErrorCode(c.error);
    const slots = status === 429 ? occupancy() : null;
    const report = (result: Transport) => {
      console.info(JSON.stringify({
        event: "upload_request", started_at: startedAt, stage, request_id: requestId,
        cf_ray: ray, upload_ref: uploadRef, offset, received_bytes: receivedBytes,
        confirmed_bytes: confirmedBytes, body_started_ms: receiveStart, body_received_ms: receiveEnd,
        confirmed_ms: confirmEnd, handler_ms: handlerEnd, transport_ms: result.elapsedMs,
        transport: result.state, status: result.state === "close" ? null : status,
        handler_status: status, code, slots,
      }));
    };
    if (transport) void transport.then(report);
    else report({ state: "handler", elapsedMs: handlerEnd });
  });
}

export function logMockupUploadLink(uploadId: string, taskId: string): void {
  console.info(JSON.stringify({
    event: "mockup_upload_link", timestamp: new Date().toISOString(),
    upload_ref: diagnosticRef(uploadId), task_ref: diagnosticRef(taskId),
  }));
}
