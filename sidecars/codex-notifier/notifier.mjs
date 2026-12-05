import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR_NAME = path.basename(path.resolve(__dirname, "..", ".."));

const HEARTBEAT_INTERVAL_MS = 15_000;
const SCAN_INTERVAL_MS = 1000;
const RETRY_DELAYS_MS = [2000, 5000, 10_000, 20_000];
const MAX_ATTEMPTS = 5;
const MAX_BODY_CHARS = 5500;
const MAX_PREVIEW_CHARS = 4000;

function resolveStateDir() {
  const fromEnv = process.env.CODEX_SUBAGENT_STATE_DIR?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) {
    return path.join(pluginData, "state");
  }
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    PLUGIN_DIR_NAME,
    "state"
  );
}

function getPaths(stateDir) {
  return {
    root: stateDir,
    jobsDir: path.join(stateDir, "jobs"),
    outboxDir: path.join(stateDir, "outbox"),
    processingDir: path.join(stateDir, "processing"),
    deliveredDir: path.join(stateDir, "delivered"),
    failedDir: path.join(stateDir, "failed"),
    statusPath: path.join(stateDir, "sidecar-status.json")
  };
}

function ensureDirs(paths) {
  for (const dir of [
    paths.root,
    paths.jobsDir,
    paths.outboxDir,
    paths.processingDir,
    paths.deliveredDir,
    paths.failedDir
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function atomicWriteJsonSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (
        (err?.code === "EPERM" || err?.code === "EBUSY") &&
        attempt < 5
      ) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function moveFileWithRetry(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (
        (err?.code === "EPERM" || err?.code === "EBUSY") &&
        attempt < 5
      ) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

function resolveAgentApiBinary() {
  const fromEnv = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (fromEnv) {
    return { exe: fromEnv, prefixArgs: ["agentapi"] };
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(os.homedir(), "AppData", "Local");
    const winExe = path.join(
      localAppData,
      "Programs",
      "antigravity",
      "resources",
      "bin",
      "language_server.exe"
    );
    if (fs.existsSync(winExe)) {
      return { exe: winExe, prefixArgs: ["agentapi"] };
    }
  }
  return { exe: "agentapi", prefixArgs: [] };
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "unknown";
  }
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const sec = ms / 1000;
  if (sec < 60) {
    return `${sec.toFixed(1)}s`;
  }
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m${rem}s`;
}

function formatUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const parts = [];
  if (typeof usage.input_tokens === "number") {
    parts.push(`input=${usage.input_tokens}`);
  }
  if (typeof usage.output_tokens === "number") {
    parts.push(`output=${usage.output_tokens}`);
  }
  if (typeof usage.reasoning_output_tokens === "number") {
    parts.push(`reasoning=${usage.reasoning_output_tokens}`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

function buildNotificationMessage(event) {
  const statusLabels = {
    completed: "Codex 完成",
    failed: "Codex 失败",
    timed_out: "Codex 超时",
    cancelled: "Codex 已取消"
  };
  const tag = statusLabels[event.status] || `Codex ${event.status}`;
  const labelPart = event.label || event.job_id;
  const title = `[${tag}] ${labelPart}`.slice(0, 120);

  const metaLines = [
    `status: ${event.status}`,
    `job_id: ${event.job_id}`,
    `tool: ${event.tool || "codex"}`,
    event.session_id
      ? `session_id: ${event.session_id} (可用 codex_reply 继续)`
      : null,
    `duration: ${formatDuration(event.duration_ms)}`,
    event.model ? `model: ${event.model}` : null,
    event.sandbox ? `sandbox: ${event.sandbox}` : null
  ].filter(Boolean);

  const usageLine = formatUsage(event.usage);
  if (usageLine) {
    metaLines.push(`usage: ${usageLine}`);
  }
  if (event.error_summary) {
    metaLines.push(`error: ${event.error_summary}`);
  }
  if (event.output_path) {
    metaLines.push(`output_path: ${event.output_path}`);
  }

  const header = metaLines.join("\n");
  let preview =
    typeof event.preview_text === "string" ? event.preview_text.trim() : "";
  if (preview.length > MAX_PREVIEW_CHARS) {
    preview = preview.slice(0, MAX_PREVIEW_CHARS);
  }

  const truncationNotice =
    event.truncated && event.output_path
      ? `\n\n[提示] 输出较长已截断，完整内容已保存至 ${event.output_path}，可调用 codex_job_status(job_id="${event.job_id}") 获取全文。`
      : "";

  let body = preview
    ? `${header}\n\n---\n${preview}${truncationNotice}`
    : `${header}${truncationNotice}`;

  if (body.length > MAX_BODY_CHARS) {
    const budget = Math.max(
      200,
      MAX_BODY_CHARS - header.length - truncationNotice.length - 40
    );
    const trimmedPreview = preview.slice(0, budget);
    body = `${header}\n\n---\n${trimmedPreview}\n...(truncated)${truncationNotice}`;
  }

  return { title, body };
}

function sendViaAgentApi(event) {
  const { exe, prefixArgs } = resolveAgentApiBinary();
  const { title, body } = buildNotificationMessage(event);
  const args = [...prefixArgs, "send-message", "--title", title];

  if (event.notify_mode === "user") {
    args.push("--as-user");
    if (typeof event.notify_model === "string" && event.notify_model.trim()) {
      args.push("--model", event.notify_model.trim());
    }
  }

  args.push(event.conversation_id, body);

  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        env: process.env
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = [err.message, stderr?.trim(), stdout?.trim()]
            .filter(Boolean)
            .join(" | ");
          reject(new Error(detail || "agentapi send-message failed"));
          return;
        }
        resolve({ stdout: stdout?.trim() || "" });
      }
    );
  });
}

function recoverProcessingFiles(paths) {
  try {
    const files = fs
      .readdirSync(paths.processingDir)
      .filter((name) => name.endsWith(".json"));
    for (const name of files) {
      const src = path.join(paths.processingDir, name);
      const dest = path.join(paths.outboxDir, name);
      try {
        moveFileWithRetry(src, dest);
      } catch (err) {
        console.error(`[codex-notifier] recover failed for ${name}:`, err.message);
      }
    }
  } catch (err) {
    console.error("[codex-notifier] recover scan error:", err.message);
  }
}

function main() {
  const stateDir = resolveStateDir();
  const paths = getPaths(stateDir);
  ensureDirs(paths);
  recoverProcessingFiles(paths);

  const startedAt = new Date().toISOString();
  let stopped = false;

  const writeHeartbeat = (extra = {}) => {
    try {
      atomicWriteJsonSync(paths.statusPath, {
        pid: process.pid,
        version: "1.0.0",
        startedAt,
        updatedAt: new Date().toISOString(),
        hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim()),
        hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()),
        hasAgentApiExe: Boolean(process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim()),
        ...extra
      });
    } catch (err) {
      console.error("[codex-notifier] failed writing heartbeat:", err.message);
    }
  };

  writeHeartbeat();
  const heartbeatTimer = setInterval(
    () => writeHeartbeat(),
    HEARTBEAT_INTERVAL_MS
  );
  heartbeatTimer.unref?.();

  let draining = false;
  let drainRequested = false;

  const processSingleEventFile = async (fileName) => {
    const outboxPath = path.join(paths.outboxDir, fileName);
    const processingPath = path.join(paths.processingDir, fileName);

    let rawContent;
    try {
      moveFileWithRetry(outboxPath, processingPath);
      rawContent = fs.readFileSync(processingPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        return;
      }
      console.error(`[codex-notifier] claim failed for ${fileName}:`, err.message);
      return;
    }

    let event;
    try {
      event = JSON.parse(rawContent);
    } catch (err) {
      console.error(`[codex-notifier] invalid JSON in ${fileName}:`, err.message);
      try {
        moveFileWithRetry(processingPath, path.join(paths.failedDir, fileName));
      } catch {
        // ignore
      }
      return;
    }

    if (
      typeof event.not_before === "number" &&
      Date.now() < event.not_before
    ) {
      try {
        moveFileWithRetry(processingPath, outboxPath);
      } catch (err) {
        console.error(
          `[codex-notifier] defer move failed for ${fileName}:`,
          err.message
        );
      }
      return;
    }

    const attempts = (Number(event.attempts) || 0) + 1;
    const jobNotifyPath = path.join(paths.jobsDir, `${event.job_id}.notify.json`);

    try {
      await sendViaAgentApi(event);
      const deliveredAt = new Date().toISOString();
      event.attempts = attempts;
      event.delivered_at = deliveredAt;
      atomicWriteJsonSync(processingPath, event);
      moveFileWithRetry(processingPath, path.join(paths.deliveredDir, fileName));

      if (event.job_id) {
        atomicWriteJsonSync(jobNotifyPath, {
          notify_status: "delivered",
          notified_at: deliveredAt,
          notify_attempts: attempts,
          notify_mode: event.notify_mode || "agent"
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        `[codex-notifier] delivery attempt ${attempts} failed for ${fileName}: ${errMsg}`
      );
      event.attempts = attempts;
      event.last_error = errMsg;

      if (attempts < MAX_ATTEMPTS) {
        const delayMs =
          RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
        event.not_before = Date.now() + delayMs;
        atomicWriteJsonSync(processingPath, event);
        moveFileWithRetry(processingPath, outboxPath);
        if (event.job_id) {
          atomicWriteJsonSync(jobNotifyPath, {
            notify_status: "retrying",
            notify_attempts: attempts,
            notify_error: errMsg,
            next_retry_at: new Date(event.not_before).toISOString()
          });
        }
      } else {
        const failedAt = new Date().toISOString();
        event.failed_at = failedAt;
        atomicWriteJsonSync(processingPath, event);
        moveFileWithRetry(processingPath, path.join(paths.failedDir, fileName));
        if (event.job_id) {
          atomicWriteJsonSync(jobNotifyPath, {
            notify_status: "failed",
            notify_failed_at: failedAt,
            notify_attempts: attempts,
            notify_error: errMsg
          });
        }
      }
    }
  };

  const drainOutbox = async () => {
    if (stopped) {
      return;
    }
    if (draining) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      do {
        drainRequested = false;
        let files = [];
        try {
          files = fs
            .readdirSync(paths.outboxDir)
            .filter((name) => name.endsWith(".json"))
            .sort();
        } catch (err) {
          console.error("[codex-notifier] outbox read error:", err.message);
          break;
        }
        for (const name of files) {
          if (stopped) {
            break;
          }
          await processSingleEventFile(name);
        }
      } while (drainRequested && !stopped);
    } finally {
      draining = false;
    }
  };

  let debounceTimer = null;
  const scheduleDrain = () => {
    if (stopped || debounceTimer) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void drainOutbox();
    }, 50);
  };

  let watcher = null;
  try {
    watcher = fs.watch(paths.outboxDir, () => {
      scheduleDrain();
    });
    watcher.on("error", (err) => {
      console.error("[codex-notifier] watcher error:", err.message);
    });
  } catch (err) {
    console.error("[codex-notifier] fs.watch unavailable:", err.message);
  }

  const scanTimer = setInterval(() => {
    void drainOutbox();
  }, SCAN_INTERVAL_MS);
  scanTimer.unref?.();

  void drainOutbox();

  const shutdown = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(heartbeatTimer);
    clearInterval(scanTimer);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    try {
      watcher?.close();
    } catch {
      // ignore
    }
    writeHeartbeat({ stopped: true, stoppedAt: new Date().toISOString() });
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
