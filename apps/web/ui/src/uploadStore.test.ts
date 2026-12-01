import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiError, UploadPausedError, type PendingUploadReceipt, type UploadProgress, type UploadReceipt } from "./api.js";
import { createUploadStore, uploadCanRetry, uploadIsBusy, uploadPhaseLine, type UploadTransport } from "./uploadStore.js";
import { UPLOAD_TOO_LARGE } from "./uploadLimit.js";

type PendingCall = {
  form: FormData;
  signal?: AbortSignal;
  progress?: (value: UploadProgress) => void;
  resolve: (value: UploadReceipt) => void;
  reject: (reason: unknown) => void;
};

function controlledTransport() {
  const calls: PendingCall[] = [];
  const transport: UploadTransport = (form, progress, signal) =>
    new Promise<UploadReceipt>((resolve, reject) => {
      calls.push({ form, signal, progress, resolve, reject });
    });
  return { calls, transport };
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function ai(name = "盒子.ai") {
  return new File(["ai"], name, { type: "application/postscript" });
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("uploadStore", () => {
  it("取消页面订阅不会中止模块级上传", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    const unsubscribe = store.subscribe(() => undefined);
    store.replaceFile("mockup", "ai", ai());
    assert.equal(fake.calls.length, 1);

    unsubscribe();
    assert.equal(fake.calls[0]?.signal?.aborted, false);
    fake.calls[0]?.resolve({ receipt: "aabbccddeeff", files: [{ field: "file", name: "盒子.ai", bytes: 2 }] });
    await flush();
    assert.equal(store.get("mockup")?.phase, "ready");
  });

  it("换文件会中止旧请求并只保留新文件", () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai("旧稿.ai"));
    const first = fake.calls[0];
    store.replaceFile("mockup", "ai", ai("新稿.ai"));

    assert.equal(first?.signal?.aborted, true);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(store.get("mockup")?.files.map((file) => file.name), ["新稿.ai"]);
  });

  it("替换已确认的文件会撤销旧回执，避免看板和磁盘留下重复待开工项", async () => {
    const fake = controlledTransport();
    const discarded: string[] = [];
    const store = createUploadStore(fake.transport, async (receipt) => {
      discarded.push(receipt);
    });
    store.replaceFile("mockup", "ai", ai("旧稿.ai"));
    fake.calls[0]?.resolve({ receipt: "aabbccddeeff", files: [{ field: "ai", name: "旧稿.ai", bytes: 2 }] });
    await flush();

    store.replaceFile("mockup", "ai", ai("新稿.ai"));
    await flush();
    assert.deepEqual(discarded, ["aabbccddeeff"]);
    assert.deepEqual(store.get("mockup")?.files.map((file) => file.name), ["新稿.ai"]);
  });

  it("对照 ready 后更换一栏会清掉另一栏的纯元数据，避免假装已经选齐", async () => {
    const fake = controlledTransport();
    const discarded: string[] = [];
    const store = createUploadStore(fake.transport, async (receipt) => {
      discarded.push(receipt);
    });
    store.replaceFile("compare", "excel", new File(["PK"], "旧表.xlsx"));
    store.replaceFile("compare", "pdf", new File(["%PDF"], "旧稿.pdf"));
    fake.calls[0]?.resolve({
      receipt: "aabbccddeeff",
      files: [
        { field: "excel", name: "旧表.xlsx", bytes: 2 },
        { field: "pdf", name: "旧稿.pdf", bytes: 4 },
      ],
    });
    await flush();

    store.replaceFile("compare", "excel", new File(["PK2"], "新表.xlsx"));
    await flush();
    assert.deepEqual(discarded, ["aabbccddeeff"]);
    assert.equal(store.get("compare")?.phase, "draft");
    assert.deepEqual(store.get("compare")?.files.map((file) => file.name), ["新表.xlsx"]);
    assert.equal(fake.calls.length, 1);

    store.replaceFile("compare", "pdf", new File(["%PDF2"], "新稿.pdf"));
    assert.equal(store.get("compare")?.phase, "uploading");
    assert.equal(fake.calls.length, 2);
  });

  it("传输进度到 100 后进入服务器确认中，收到回执才 ready", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    fake.calls[0]?.progress?.({ pct: 100, loaded: 2, total: 2 });

    const confirming = store.get("mockup");
    assert.equal(confirming?.phase, "confirming");
    assert.equal(confirming && uploadPhaseLine(confirming, "可以开始"), "文件已传完，服务器正在确认");

    fake.calls[0]?.resolve({ receipt: "aabbccddeeff", files: [{ field: "file", name: "盒子.ai", bytes: 2 }] });
    await flush();
    assert.equal(store.get("mockup")?.phase, "ready");
    assert.equal(store.get("mockup")?.receipt, "aabbccddeeff");
    assert.equal(store.get("mockup")?.files[0]?.file, undefined);
  });

  it("网络失败保留当前文件并给出可重试错误", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    fake.calls[0]?.reject(new Error("上传中断。请检查网络后重新上传。"));
    await flush();

    assert.equal(store.get("mockup")?.phase, "failed");
    assert.match(store.get("mockup")?.error || "", /上传中断/);
    assert.deepEqual(store.get("mockup")?.files.map((file) => file.name), ["盒子.ai"]);
  });

  it("自动重连耗尽后进入可继续状态，不丢文件或上传会话", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    fake.calls[0]?.progress?.({ pct: 48, loaded: 1, total: 2, phase: "retrying", retryAttempt: 2, uploadId: "112233445566" });
    assert.equal(store.get("mockup")?.phase, "retrying");
    assert.equal(store.get("mockup")?.retryAttempt, 2);
    fake.calls[0]?.reject(new UploadPausedError("上传已暂停，可继续", "112233445566"));
    await flush();
    assert.equal(store.get("mockup")?.phase, "paused");
    assert.equal(store.get("mockup")?.uploadId, "112233445566");
    assert.ok(store.get("mockup")?.files[0]?.file);
    assert.equal(uploadCanRetry(store.get("mockup")), true);

    store.retry("mockup");
    assert.equal(fake.calls.length, 2);
    assert.equal(store.get("mockup")?.phase, "uploading");
  });

  it("等待上传通道时保留文件，整页离开后重选原稿沿用上传身份", () => {
    const storage = memoryStorage();
    const fake = controlledTransport();
    const owner = "ou_waiting_for_slot";
    const store = createUploadStore(fake.transport, async () => undefined, storage, owner);
    const selected = ai();
    store.replaceFile("mockup", "ai", selected);
    fake.calls[0]?.progress?.({ pct: 0, loaded: 0, total: 2, phase: "waiting" });
    const waiting = store.get("mockup");
    assert.ok(waiting);
    assert.equal(waiting.files[0]?.file, selected);
    assert.equal(uploadIsBusy(waiting), true);
    assert.equal(uploadCanRetry(waiting), false);
    assert.equal(uploadPhaseLine(waiting, ""), "等待上传通道，空闲后自动继续");
    store.abortAll();
    assert.equal(fake.calls[0]?.signal?.aborted, true);

    const resumedTransport = controlledTransport();
    const resumed = createUploadStore(resumedTransport.transport, async () => undefined, storage, owner);
    assert.equal(resumed.get("mockup")?.phase, "paused");
    assert.match(resumed.get("mockup")?.error || "", /重新选择同一文件/);
    resumed.replaceFile("mockup", "ai", selected);
    assert.equal(resumedTransport.calls[0]?.form.get("client_upload_id"), waiting.clientUploadId);
  });

  it("并发占满前后暂停，手动继续沿用文件、上传身份和确认进度", async () => {
    const storage = memoryStorage();
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport, async () => undefined, storage, "ou_slots_full");
    const selected = ai();
    store.replaceFile("mockup", "ai", selected);
    const clientUploadId = fake.calls[0]?.form.get("client_upload_id");
    assert.ok(clientUploadId);
    const busy = new ApiError(429, "上传通道忙，请稍后继续", false, "upload_concurrency_busy");
    fake.calls[0]?.reject(busy);
    await flush();

    assert.equal(store.get("mockup")?.phase, "paused");
    assert.equal(store.get("mockup")?.uploadId, undefined);
    assert.equal(store.get("mockup")?.loaded, 0);
    assert.equal(uploadPhaseLine(store.get("mockup")!, ""), busy.message);
    assert.equal(uploadCanRetry(store.get("mockup")), true);
    const restored = createUploadStore(controlledTransport().transport, async () => undefined, storage, "ou_slots_full");
    assert.equal(restored.get("mockup")?.phase, "paused");
    assert.equal(restored.get("mockup")?.clientUploadId, clientUploadId);
    assert.match(restored.get("mockup")?.error || "", /重新选择同一文件/);
    assert.equal(fake.calls.length, 1);

    store.retry("mockup");
    assert.equal(fake.calls[1]?.form.get("file"), selected);
    assert.equal(fake.calls[1]?.form.get("client_upload_id"), clientUploadId);
    const serverId = "112233445566";
    fake.calls[1]?.progress?.({ pct: 50, loaded: 1, total: 2, uploadId: serverId });
    fake.calls[1]?.reject(busy);
    await flush();

    assert.equal(store.get("mockup")?.phase, "paused");
    assert.equal(store.get("mockup")?.uploadId, serverId);
    assert.equal(store.get("mockup")?.loaded, 1);
    assert.equal(store.get("mockup")?.pct, 50);
    store.retry("mockup");
    assert.equal(fake.calls[2]?.form.get("file"), selected);
    assert.equal(fake.calls[2]?.form.get("client_upload_id"), clientUploadId);
    fake.calls[2]?.resolve({ receipt: serverId, files: [{ field: "ai", name: selected.name, bytes: selected.size }] });
    await flush();
    assert.equal(store.get("mockup")?.phase, "ready");
    assert.equal(store.get("mockup")?.receipt, serverId);
  });

  it("其他 429 拒绝不给继续上传按钮", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    const quota = new ApiError(429, "待开工上传已达暂存上限");
    fake.calls[0]?.reject(quota);
    await flush();

    assert.equal(store.get("mockup")?.phase, "failed");
    assert.equal(store.get("mockup")?.error, quota.message);
    assert.equal(uploadCanRetry(store.get("mockup")), false);
    store.retry("mockup");
    assert.equal(fake.calls.length, 1);
  });

  it("首次会话未确认时保留为状态未知，不声称服务器已经保存分片", async () => {
    const storage = memoryStorage();
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport, async () => undefined, storage, "ou_unknown_session");
    const selected = ai();
    store.replaceFile("mockup", "ai", selected);
    const clientUploadId = store.get("mockup")?.clientUploadId;
    fake.calls[0]?.reject(new UploadPausedError("暂时无法确认服务器是否收到这次上传"));
    await flush();

    assert.equal(store.get("mockup")?.phase, "failed");
    assert.equal(store.get("mockup")?.recoverable, true);
    assert.equal(store.get("mockup")?.uploadId, undefined);
    assert.doesNotMatch(store.get("mockup")?.error || "", /已保存收到的部分/);

    const resumed = controlledTransport();
    const restored = createUploadStore(resumed.transport, async () => undefined, storage, "ou_unknown_session");
    assert.equal(restored.get("mockup")?.phase, "failed");
    assert.equal(restored.get("mockup")?.recoverable, true);
    assert.match(restored.get("mockup")?.error || "", /无法确认服务器状态/);

    restored.replaceFile("mockup", "ai", selected);
    assert.equal(resumed.calls.length, 1);
    assert.equal(restored.get("mockup")?.phase, "uploading");
    assert.equal(restored.get("mockup")?.clientUploadId, clientUploadId);
  });

  it("确定性文件校验失败不会被同一会话的快照覆盖", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    const clientUploadId = store.get("mockup")?.clientUploadId;
    assert.ok(clientUploadId);
    fake.calls[0]?.progress?.({ pct: 100, loaded: 2, total: 2, phase: "confirming", uploadId: "445566778899" });
    fake.calls[0]?.reject(new ApiError(400, "不是有效的 AI"));
    await flush();

    const partial = {
      id: "445566778899",
      kind: "mockup" as const,
      client_upload_id: clientUploadId,
      files: [{ field: "ai", name: "盒子.ai", bytes: 2, received: 2 }],
      bytes: 2,
      received: 2,
      created_at: "2026-08-26T08:00:00.000Z",
      phase: "paused" as const,
    };
    assert.equal(store.get("mockup")?.phase, "failed");
    assert.equal(store.get("mockup")?.recoverable, false);
    assert.equal(uploadCanRetry(store.get("mockup")), false);
    assert.equal(store.recover("mockup", partial), false);
    assert.equal(store.recover("mockup", { ...partial, phase: "ready" }), false);
    assert.equal(store.get("mockup")?.error, "不是有效的 AI");
    store.retry("mockup");
    assert.equal(fake.calls.length, 1);
    assert.equal(store.get("mockup")?.phase, "failed");
  });

  it("历史记录删除暂停上传后，按服务器 upload id 同步清掉本地会话", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    fake.calls[0]?.progress?.({ pct: 48, loaded: 1, total: 2, phase: "retrying", uploadId: "112233445566" });
    fake.calls[0]?.reject(new UploadPausedError("上传已暂停，可继续", "112233445566"));
    await flush();

    store.clear("mockup", "another-upload");
    assert.equal(store.get("mockup")?.uploadId, "112233445566");
    store.clear("mockup", "112233445566");
    assert.equal(store.get("mockup"), null);
  });

  it("响应丢失后用同一 client id 的服务端回执恢复，并在开工后释放状态", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    const clientUploadId = store.get("mockup")?.clientUploadId;
    assert.ok(clientUploadId);
    fake.calls[0]?.reject(new UploadPausedError("暂时无法确认服务器是否收到这次上传"));
    await flush();
    assert.ok(store.get("mockup")?.files[0]?.file);

    const recovered = store.recover("mockup", {
      id: "112233445566",
      kind: "mockup",
      client_upload_id: clientUploadId,
      files: [{ field: "ai", name: "盒子.ai", bytes: 2, received: 2 }],
      bytes: 2,
      received: 2,
      created_at: "2026-08-26T08:00:00.000Z",
      phase: "ready",
    });
    assert.equal(recovered, true);
    assert.equal(store.get("mockup")?.phase, "ready");
    assert.equal(store.get("mockup")?.receipt, "112233445566");
    assert.equal(store.get("mockup")?.files[0]?.file, undefined);

    store.clear("mockup", "112233445566");
    assert.equal(store.get("mockup"), null);
  });

  it("重选原稿后，等候或重连时保留服务器上次确认的字节数", async () => {
    const file = ai();
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    const receipt: PendingUploadReceipt = {
      id: "112233445566",
      client_upload_id: "client-last-confirmed",
      kind: "mockup",
      phase: "paused",
      files: [{ field: "ai", name: file.name, bytes: file.size, received: 1, last_modified: file.lastModified }],
      bytes: file.size,
      received: 1,
      created_at: "2026-12-01T08:00:00.000Z",
    };
    store.restore("mockup", receipt);

    assert.equal(store.replaceFile("mockup", "ai", file).loaded, 1);
    for (const phase of ["waiting", "retrying"] as const) {
      fake.calls[0]?.progress?.({ pct: 0, loaded: 0, total: file.size, phase });
      assert.equal(store.get("mockup")?.loaded, 1);
      assert.equal(store.get("mockup")?.pct, 50);
    }
    fake.calls[0]?.reject(new UploadPausedError("暂时无法确认服务器是否收到这次上传"));
    await flush();

    let resumed = store.get("mockup");
    assert.equal(resumed?.phase, "paused");
    assert.equal(resumed?.uploadId, receipt.id);
    assert.equal(resumed?.loaded, 1);
    assert.match(resumed.error || "", /服务器已保存确认的分片/);

    store.retry("mockup");
    fake.calls[1]?.progress?.({ pct: 0, loaded: 0, total: file.size, uploadId: receipt.id });
    resumed = store.get("mockup");
    assert.equal(resumed?.loaded, 0);
  });

  it("审稿重选第一份原稿时保留这组文件的已确认进度", () => {
    const excel = new File(["excel"], "确认单.xlsx");
    const pdf = new File(["pdf"], "包装稿.pdf");
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.restore("compare", {
      id: "112233445566",
      client_upload_id: "client-compare-confirmed",
      kind: "compare",
      phase: "paused",
      files: [
        { field: "excel", name: excel.name, bytes: excel.size, received: 3, last_modified: excel.lastModified },
        { field: "pdf", name: pdf.name, bytes: pdf.size, received: 1, last_modified: pdf.lastModified },
      ],
      bytes: excel.size + pdf.size,
      received: 4,
      created_at: "2026-12-01T08:00:00.000Z",
    });

    const restored = store.replaceFile("compare", "excel", excel);
    assert.equal(restored.phase, "paused");
    assert.equal(restored.loaded, 4);
    assert.equal(restored.pct, 50);
    assert.match(restored.error || "", /重新选择同一文件/);
    assert.equal(fake.calls.length, 0);
  });

  it("重开 0 B 会话时明确显示服务器确认量，轮询后仍可重选同一份文件", () => {
    const file = ai();
    const store = createUploadStore(controlledTransport().transport);
    const receipt: PendingUploadReceipt = {
      id: "112233445566",
      client_upload_id: "client-zero-confirmed",
      kind: "mockup",
      phase: "paused",
      files: [{ field: "ai", name: file.name, bytes: file.size, received: 0 }],
      bytes: file.size,
      received: 0,
      created_at: "2026-12-01T08:00:00.000Z",
    };
    assert.equal(store.restore("mockup", receipt), true);
    assert.equal(store.recover("mockup", receipt), true);
    assert.match(uploadPhaseLine(store.get("mockup")!, ""), /服务器尚未确认收到分片.*重新选择同一文件/);
  });

  it("整页刷新恢复部分会话后，轮询不会覆盖重选同一文件的指引", () => {
    const store = createUploadStore(controlledTransport().transport);
    const paused = {
      id: "112233445566",
      kind: "mockup" as const,
      client_upload_id: "client-paused-refresh",
      files: [{ field: "ai", name: "盒子.ai", bytes: 2, received: 1 }],
      bytes: 2,
      received: 1,
      created_at: "2026-08-26T08:00:00.000Z",
      phase: "paused" as const,
    };
    store.restore("mockup", paused);
    assert.match(store.get("mockup")?.error || "", /重新选择同一文件/);
    assert.equal(store.recover("mockup", paused), true);
    assert.match(store.get("mockup")?.error || "", /重新选择同一文件/);
  });

  it("整页刷新中断请求后保留本次上传身份，并在重选同一文件后续传", async () => {
    const storage = memoryStorage();
    const firstTransport = controlledTransport();
    const source = ai("刷新续传.ai");
    const first = createUploadStore(firstTransport.transport, async () => undefined, storage, "ou_refresh_owner");
    first.replaceFile("mockup", "ai", source, { productName: "刷新续传", packSurface: "carton" });
    firstTransport.calls[0]?.progress?.({
      pct: 50,
      loaded: 1,
      total: 2,
      phase: "uploading",
      uploadId: "112233445566",
    });
    const clientUploadId = first.get("mockup")?.clientUploadId;
    assert.ok(clientUploadId);
    first.abortAll();
    assert.equal(firstTransport.calls[0]?.signal?.aborted, true);
    firstTransport.calls[0]?.reject(new ApiError(0, "上传已停止"));
    await flush();

    const resumedTransport = controlledTransport();
    const discarded: string[] = [];
    const resumed = createUploadStore(resumedTransport.transport, async (id) => {
      discarded.push(id);
    }, storage, "ou_refresh_owner");
    assert.equal(resumed.get("mockup")?.phase, "paused");
    assert.equal(resumed.get("mockup")?.clientUploadId, clientUploadId);
    assert.equal(resumed.get("mockup")?.uploadId, "112233445566");
    assert.equal(resumed.get("mockup")?.files[0]?.file, undefined);
    assert.match(resumed.get("mockup")?.error || "", /重新选择同一文件/);

    resumed.replaceFile("mockup", "ai", source);
    assert.equal(resumedTransport.calls.length, 1);
    assert.equal(resumed.get("mockup")?.clientUploadId, clientUploadId);
    assert.equal(resumed.get("mockup")?.uploadId, "112233445566");
    assert.deepEqual(discarded, []);
    resumed.abortAll();
  });

  it("同一会话在别处完成时，重选的文件继续校验后才放行回执", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    const selected = ai();
    store.replaceFile("mockup", "ai", selected);
    const clientUploadId = store.get("mockup")?.clientUploadId;
    const receipt = {
      id: "44556677aa99",
      kind: "mockup" as const,
      client_upload_id: clientUploadId,
      files: [{ field: "ai", name: selected.name, bytes: selected.size, received: selected.size }],
      bytes: selected.size,
      received: selected.size,
      created_at: "2026-08-26T08:00:00.000Z",
      phase: "ready" as const,
    };
    fake.calls[0]?.reject(new UploadPausedError("已暂停", receipt.id));
    await flush();
    store.replaceFile("mockup", "ai", selected);
    assert.equal(store.recover("mockup", receipt), false);
    assert.equal(store.get("mockup")?.phase, "uploading");
    assert.equal(fake.calls[1]?.signal?.aborted, false);
    fake.calls[1]?.progress?.({
      phase: "confirming", pct: 100, total: selected.size, loaded: selected.size, uploadId: receipt.id,
    });
    assert.equal(store.recover("mockup", receipt), true);
    assert.equal(store.get("mockup")?.phase, "ready");
  });

  it("按登录人隔离刷新状态，切换账号不会看到上一人的文件名", () => {
    const storage = memoryStorage();
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport, async () => undefined, storage, "ou_owner_a");
    store.replaceFile("mockup", "ai", ai("甲账号稿件.ai"));
    assert.equal(store.get("mockup")?.files[0]?.name, "甲账号稿件.ai");

    store.setOwner("ou_owner_b");
    assert.equal(store.get("mockup"), null);

    store.setOwner("ou_owner_a");
    assert.equal(store.get("mockup")?.phase, "failed");
    assert.equal(store.get("mockup")?.recoverable, true);
    assert.match(store.get("mockup")?.error || "", /无法确认服务器状态/);
    assert.equal(store.get("mockup")?.files[0]?.name, "甲账号稿件.ai");
    store.abortAll();
  });

  it("不会用另一次同文件上传的 client id 覆盖当前失败状态", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    fake.calls[0]?.reject(new Error("上传失败"));
    await flush();
    assert.equal(
      store.recover("mockup", {
        id: "223344556677",
        kind: "mockup",
        client_upload_id: "another-client-id",
        files: [{ field: "ai", name: "盒子.ai", bytes: 2, received: 2 }],
        bytes: 2,
        received: 2,
        created_at: "2026-08-26T08:00:00.000Z",
        phase: "ready",
      }),
      false,
    );
    assert.equal(store.get("mockup")?.phase, "failed");
  });

  it("放弃失败上传会立即释放 File，放弃 ready 还会删除服务端回执", async () => {
    const fake = controlledTransport();
    const discarded: string[] = [];
    const store = createUploadStore(fake.transport, async (receipt) => {
      discarded.push(receipt);
    });
    store.replaceFile("mockup", "ai", ai("失败稿.ai"));
    fake.calls[0]?.reject(new Error("上传失败"));
    await flush();
    const failedClientId = store.get("mockup")?.clientUploadId;
    assert.ok(failedClientId);
    assert.ok(store.get("mockup")?.files[0]?.file);
    await store.abandon("mockup");
    assert.equal(store.get("mockup"), null);

    store.replaceFile("mockup", "ai", ai("已收稿.ai"));
    fake.calls[1]?.resolve({ receipt: "ffeeddccbbaa", files: [{ field: "ai", name: "已收稿.ai", bytes: 2 }] });
    await flush();
    await store.abandon("mockup");
    assert.equal(store.get("mockup"), null);
    assert.deepEqual(discarded, [failedClientId, "ffeeddccbbaa"]);
  });

  it("服务端放弃失败时保留本地会话和文件，允许再次删除", async () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport, async () => {
      throw new Error("删除暂存失败");
    });
    store.replaceFile("mockup", "ai", ai("待重试删除.ai"));
    fake.calls[0]?.reject(new Error("上传失败"));
    await flush();

    await assert.rejects(store.abandon("mockup"), /删除暂存失败/);
    assert.equal(store.get("mockup")?.files[0]?.name, "待重试删除.ai");
    assert.ok(store.get("mockup")?.files[0]?.file);
  });

  it("超过 100 MB 立即拒绝，不创建网络请求", () => {
    const storage = memoryStorage();
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport, async () => undefined, storage, "ou_oversize_owner");
    const huge = ai("超大.ai");
    Object.defineProperty(huge, "size", { value: 100 * 1024 * 1024 + 1 });

    store.replaceFile("mockup", "ai", huge);
    assert.equal(fake.calls.length, 0);
    assert.equal(store.get("mockup")?.phase, "failed");
    assert.equal(store.get("mockup")?.error, UPLOAD_TOO_LARGE);
    assert.equal(store.get("mockup")?.error, "文件太大，请压到 99MB 以内再传（多份合计）");

    const restored = createUploadStore(controlledTransport().transport, async () => undefined, storage, "ou_oversize_owner");
    assert.equal(restored.get("mockup")?.phase, "failed");
    assert.equal(restored.get("mockup")?.recoverable, false);
    assert.equal(restored.get("mockup")?.error, UPLOAD_TOO_LARGE);
  });

  it("整页卸载入口会中止两台正在进行的请求", () => {
    const fake = controlledTransport();
    const store = createUploadStore(fake.transport);
    store.replaceFile("mockup", "ai", ai());
    store.replaceFile("compare", "excel", new File(["x"], "表.xlsx"));
    store.replaceFile("compare", "pdf", new File(["p"], "稿.pdf"));
    assert.equal(fake.calls.length, 2);

    store.abortAll();
    assert.equal(fake.calls[0]?.signal?.aborted, true);
    assert.equal(fake.calls[1]?.signal?.aborted, true);
  });
});
