import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR_NAME = path.basename(path.resolve(__dirname, ".."));

export const DEFAULT_TIMEOUT_SEC = 600;
export const MIN_TIMEOUT_SEC = 10;
export const MAX_TIMEOUT_SEC = 3600;
export const SIDECAR_HEARTBEAT_STALE_MS = 60_000;

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

export function resolveCodexBin() {
  const fromEnv = process.env.CODEX_BIN?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const candidates = [];
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      path.join(os.homedir(), ".local", "bin", "codex.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Codex.app/Contents/Resources/codex",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex"
    );
  } else {
    candidates.push(
      path.join(os.homedir(), ".local", "bin", "codex"),
      "/usr/local/bin/codex"
    );
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore probe failure
    }
  }

  return "codex";
}

export function resolveStateDir() {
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

export function getStatePaths(stateDir = resolveStateDir()) {
  return {
    root: stateDir,
    jobsDir: path.join(stateDir, "jobs"),
    outboxDir: path.join(stateDir, "outbox"),
    processingDir: path.join(stateDir, "processing"),
    deliveredDir: path.join(stateDir, "delivered"),
    failedDir: path.join(stateDir, "failed"),
    sidecarStatusPath: path.join(stateDir, "sidecar-status.json")
  };
}

export function ensureStateDirs(stateDir = resolveStateDir()) {
  const paths = getStatePaths(stateDir);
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
  return paths;
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");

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

export function atomicWriteJsonSync(filePath, data) {
  atomicWriteFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clampTimeoutSec(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_TIMEOUT_SEC;
  }
  return Math.max(
    MIN_TIMEOUT_SEC,
    Math.min(MAX_TIMEOUT_SEC, Math.round(value))
  );
}

export function validateDirectory(dirPath, label = "cwd") {
  if (dirPath === undefined) {
    return undefined;
  }
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    throw new Error(`${label} must be a non-empty directory path.`);
  }
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`${label} does not exist or is not a directory: ${dirPath}`);
  }
  return dirPath;
}

export function appendStringArrayFlags(args, flag, items, label) {
  if (items === undefined) {
    return;
  }
  if (!Array.isArray(items)) {
    throw new Error(`${label} must be an array of strings.`);
  }
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${label} entries must be non-empty strings.`);
    }
    args.push(flag, item);
  }
}

export function validateConversationId(conversationId) {
  if (conversationId === undefined || conversationId === null) {
    return undefined;
  }
  if (typeof conversationId !== "string" || !conversationId.trim()) {
    throw new Error("`notify_conversation_id` must be a non-empty string.");
  }
  const clean = conversationId.trim();
  if (!CONVERSATION_ID_RE.test(clean)) {
    throw new Error(
      "`notify_conversation_id` contains invalid characters or length."
    );
  }
  return clean;
}

export function validateNotifyMode(notifyMode) {
  if (notifyMode === undefined || notifyMode === null) {
    return "agent";
  }
  if (notifyMode === "agent" || notifyMode === "user") {
    return notifyMode;
  }
  throw new Error('`notify_mode` must be either "agent" or "user".');
}

export function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function killProcessTree(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve(false);
  }
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore"
        });
        killer.on("error", () => {
          try {
            process.kill(pid);
            resolve(true);
          } catch {
            resolve(false);
          }
        });
        killer.on("close", (code) => {
          if (code === 0) {
            resolve(true);
            return;
          }
          try {
            process.kill(pid);
            resolve(true);
          } catch {
            resolve(false);
          }
        });
      } catch {
        try {
          process.kill(pid);
          resolve(true);
        } catch {
          resolve(false);
        }
      }
    });
  }

  try {
    process.kill(pid, "SIGTERM");
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

export function extractErrorText(ev) {
  if (!ev || typeof ev !== "object") {
    return "";
  }
  if (typeof ev.message === "string" && ev.message.trim()) {
    return ev.message.trim();
  }
  if (typeof ev.error === "string" && ev.error.trim()) {
    return ev.error.trim();
  }
  if (
    ev.error &&
    typeof ev.error.message === "string" &&
    ev.error.message.trim()
  ) {
    return ev.error.message.trim();
  }
  if (ev.item && typeof ev.item.message === "string" && ev.item.message.trim()) {
    return ev.item.message.trim();
  }
  if (ev.item && typeof ev.item.text === "string" && ev.item.text.trim()) {
    return ev.item.text.trim();
  }
  return "";
}

export function formatFooter({ sessionId, sandbox, model, usage }) {
  const lines = [];
  if (sessionId) {
    lines.push(`session_id: ${sessionId}`);
  }
  if (sandbox) {
    lines.push(`sandbox: ${sandbox}`);
  }
  if (model) {
    lines.push(`model: ${model}`);
  }
  if (usage && typeof usage === "object") {
    const parts = [];
    if (typeof usage.input_tokens === "number") {
      parts.push(`input_tokens=${usage.input_tokens}`);
    }
    if (typeof usage.output_tokens === "number") {
      parts.push(`output_tokens=${usage.output_tokens}`);
    }
    if (typeof usage.reasoning_output_tokens === "number") {
      parts.push(`reasoning_output_tokens=${usage.reasoning_output_tokens}`);
    }
    if (parts.length > 0) {
      lines.push(`usage: ${parts.join(", ")}`);
    }
  }
  if (lines.length === 0) {
    return "";
  }
  return `\n\n---\n${lines.join("\n")}`;
}

export function buildCodexInvocation(params) {
  if (typeof params.prompt !== "string" || !params.prompt.trim()) {
    throw new Error("`prompt` must be a non-empty string.");
  }
  const cwd = validateDirectory(params.cwd, "cwd");
  const sandbox = params.sandbox || "read-only";
  const timeoutSec = clampTimeoutSec(params.timeout_sec);

  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-s",
    sandbox,
    "-o",
    "__LAST_MSG_TMP__"
  ];

  if (cwd) {
    args.push("-C", cwd);
  }
  if (typeof params.model === "string" && params.model.trim()) {
    args.push("-m", params.model.trim());
  }
  if (
    typeof params.reasoning_effort === "string" &&
    params.reasoning_effort.trim()
  ) {
    args.push("-c", `model_reasoning_effort=${params.reasoning_effort.trim()}`);
  }
  appendStringArrayFlags(args, "--add-dir", params.add_dirs, "add_dirs");
  appendStringArrayFlags(args, "-i", params.images, "images");
  if (params.ephemeral === true) {
    args.push("--ephemeral");
  }
  args.push("-");

  return {
    tool: "codex",
    args,
    cwd,
    stdinText: params.prompt,
    timeoutSec,
    sandboxLabel: sandbox,
    modelLabel: params.model?.trim()
  };
}

export function buildCodexReplyInvocation(params) {
  if (typeof params.session_id !== "string" || !params.session_id.trim()) {
    throw new Error("`session_id` must be a non-empty string.");
  }
  if (typeof params.prompt !== "string" || !params.prompt.trim()) {
    throw new Error("`prompt` must be a non-empty string.");
  }
  const cwd = validateDirectory(params.cwd, "cwd");
  const timeoutSec = clampTimeoutSec(params.timeout_sec);

  const args = [
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "--all",
    "-o",
    "__LAST_MSG_TMP__"
  ];

  if (typeof params.model === "string" && params.model.trim()) {
    args.push("-m", params.model.trim());
  }
  if (
    typeof params.reasoning_effort === "string" &&
    params.reasoning_effort.trim()
  ) {
    args.push("-c", `model_reasoning_effort=${params.reasoning_effort.trim()}`);
  }
  if (typeof params.sandbox === "string" && params.sandbox.trim()) {
    args.push("-c", `sandbox_mode="${params.sandbox.trim()}"`);
  }
  appendStringArrayFlags(args, "-i", params.images, "images");
  args.push(params.session_id.trim(), "-");

  return {
    tool: "codex_reply",
    args,
    cwd,
    stdinText: params.prompt,
    timeoutSec,
    sandboxLabel: params.sandbox?.trim(),
    modelLabel: params.model?.trim()
  };
}

export function buildCodexReviewInvocation(params) {
  const cwd = validateDirectory(params.cwd, "cwd");
  const timeoutSec = clampTimeoutSec(params.timeout_sec);

  const args = ["exec", "review", "--json", "-o", "__LAST_MSG_TMP__"];

  if (params.uncommitted === true) {
    args.push("--uncommitted");
  }
  if (typeof params.base === "string" && params.base.trim()) {
    args.push("--base", params.base.trim());
  }
  if (typeof params.commit === "string" && params.commit.trim()) {
    args.push("--commit", params.commit.trim());
  }
  if (typeof params.title === "string" && params.title.trim()) {
    args.push("--title", params.title.trim());
  }
  if (typeof params.model === "string" && params.model.trim()) {
    args.push("-m", params.model.trim());
  }
  if (
    typeof params.reasoning_effort === "string" &&
    params.reasoning_effort.trim()
  ) {
    args.push("-c", `model_reasoning_effort=${params.reasoning_effort.trim()}`);
  }
  if (params.ephemeral === true) {
    args.push("--ephemeral");
  }

  const hasPrompt =
    typeof params.prompt === "string" && params.prompt.trim().length > 0;
  if (hasPrompt) {
    args.push("-");
  }

  return {
    tool: "codex_review",
    args,
    cwd,
    stdinText: hasPrompt ? params.prompt : "",
    timeoutSec,
    sandboxLabel: undefined,
    modelLabel: params.model?.trim()
  };
}

export async function runCodexProcess({
  args,
  cwd,
  stdinText,
  timeoutSec,
  sandboxLabel,
  modelLabel,
  signal,
  onSpawn,
  onProgress,
  onSessionId
}) {
  const codexBin = resolveCodexBin();
  const lastMsgTmpPath = path.join(
    os.tmpdir(),
    `codex-mcp-last-${process.pid}-${crypto.randomUUID()}.txt`
  );
  const finalArgs = args.map((a) =>
    a === "__LAST_MSG_TMP__" ? lastMsgTmpPath : a
  );
  const startedAtMs = Date.now();

  let child;
  let timer;
  let timedOut = false;
  let cancelled = false;
  let abortHandler;

  try {
    return await new Promise((resolve) => {
      if (signal?.aborted) {
        const footer = formatFooter({
          sessionId: null,
          sandbox: sandboxLabel,
          model: modelLabel,
          usage: null
        });
        const errorSummary = "Cancelled before starting.";
        resolve({
          ok: false,
          status: "cancelled",
          sessionId: null,
          responseText: "",
          formattedText: `${errorSummary}${footer}`,
          errorSummary,
          errors: [errorSummary],
          exitCode: null,
          usage: null,
          sandbox: sandboxLabel || null,
          model: modelLabel || null,
          durationMs: 0
        });
        return;
      }

      const spawnOpts = {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      };
      if (cwd) {
        spawnOpts.cwd = cwd;
      }

      try {
        child = spawn(codexBin, finalArgs, spawnOpts);
      } catch (err) {
        const msg = `Failed to spawn Codex CLI (${codexBin}): ${err.message}`;
        resolve({
          ok: false,
          status: "failed",
          sessionId: null,
          responseText: "",
          formattedText: msg,
          errorSummary: msg,
          errors: [msg],
          exitCode: null,
          usage: null,
          sandbox: sandboxLabel || null,
          model: modelLabel || null,
          durationMs: Date.now() - startedAtMs
        });
        return;
      }

      if (typeof onSpawn === "function" && child.pid) {
        try {
          onSpawn(child.pid);
        } catch {
          // ignore callback failure
        }
      }

      let sessionId = null;
      const agentMessages = [];
      const errors = [];
      const rawNonJsonStdout = [];
      let usage = null;
      let stderrText = "";
      let progressCount = 0;

      const emitProgress = (message) => {
        progressCount += 1;
        if (typeof onProgress === "function") {
          try {
            onProgress(progressCount, message);
          } catch {
            // ignore callback failure
          }
        }
      };

      const stdoutRl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity
      });

      stdoutRl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          rawNonJsonStdout.push(line);
          return;
        }

        if (!ev || typeof ev !== "object") {
          return;
        }

        switch (ev.type) {
          case "thread.started": {
            const nextSessionId = ev.thread_id || ev.session_id || sessionId;
            if (nextSessionId && nextSessionId !== sessionId) {
              sessionId = nextSessionId;
              if (typeof onSessionId === "function") {
                try {
                  onSessionId(sessionId);
                } catch {
                  // ignore callback failure
                }
              }
            }
            emitProgress("Codex session started");
            break;
          }
          case "turn.started": {
            emitProgress("Codex turn started");
            break;
          }
          case "item.completed": {
            if (
              ev.item?.type === "agent_message" &&
              typeof ev.item.text === "string"
            ) {
              agentMessages.push(ev.item.text);
              emitProgress("Received agent message");
            } else if (ev.item?.type === "error") {
              const msg = extractErrorText(ev) || "Codex item error";
              errors.push(msg);
            }
            break;
          }
          case "turn.completed": {
            if (ev.usage && typeof ev.usage === "object") {
              usage = ev.usage;
            }
            emitProgress("Codex turn completed");
            break;
          }
          case "turn.failed":
          case "error": {
            const msg = extractErrorText(ev) || `Codex event: ${ev.type}`;
            errors.push(msg);
            break;
          }
          default:
            break;
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrText.length < 16384) {
          stderrText += chunk.toString("utf8");
        }
      });

      let settled = false;
      const finish = (code, spawnErr) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        if (signal && abortHandler) {
          signal.removeEventListener("abort", abortHandler);
        }
        stdoutRl.close();

        let responseText = agentMessages.join("\n\n").trim();
        if (!responseText && fs.existsSync(lastMsgTmpPath)) {
          try {
            responseText = fs.readFileSync(lastMsgTmpPath, "utf8").trim();
          } catch {
            // ignore fallback read failure
          }
        }
        if (!responseText && rawNonJsonStdout.length > 0) {
          responseText = rawNonJsonStdout.join("\n").trim();
        }

        const footer = formatFooter({
          sessionId,
          sandbox: sandboxLabel,
          model: modelLabel,
          usage
        });

        const failed =
          Boolean(spawnErr) ||
          timedOut ||
          cancelled ||
          code !== 0 ||
          (errors.length > 0 && !responseText);

        const durationMs = Math.max(0, Date.now() - startedAtMs);

        if (failed) {
          const failureReasons = [];
          if (spawnErr) {
            failureReasons.push(`Spawn error: ${spawnErr.message}`);
          }
          if (cancelled) {
            failureReasons.push("Cancelled by user or client");
          }
          if (timedOut) {
            failureReasons.push(`Timed out after ${timeoutSec}s`);
          }
          if (!cancelled && typeof code === "number" && code !== 0) {
            failureReasons.push(`Codex exited with code ${code}`);
          }
          if (errors.length > 0) {
            failureReasons.push(`Errors: ${errors.join(" | ")}`);
          }
          const summary = failureReasons.join(" | ") || "Codex failed";
          if (responseText) {
            failureReasons.push(`Partial output:\n${responseText}`);
          }
          const stderrSnippet = stderrText.trim().slice(-2000);
          if (stderrSnippet) {
            failureReasons.push(`stderr:\n${stderrSnippet}`);
          }

          const status = cancelled
            ? "cancelled"
            : timedOut
              ? "timed_out"
              : "failed";

          resolve({
            ok: false,
            status,
            sessionId,
            responseText,
            formattedText: `${failureReasons.join("\n\n")}${footer}`,
            errorSummary: summary,
            errors,
            exitCode: typeof code === "number" ? code : null,
            usage,
            sandbox: sandboxLabel || null,
            model: modelLabel || null,
            durationMs
          });
          return;
        }

        const finalOutput =
          responseText || "(Codex completed with empty text output.)";
        resolve({
          ok: true,
          status: "completed",
          sessionId,
          responseText: finalOutput,
          formattedText: `${finalOutput}${footer}`,
          errorSummary: null,
          errors,
          exitCode: typeof code === "number" ? code : 0,
          usage,
          sandbox: sandboxLabel || null,
          model: modelLabel || null,
          durationMs
        });
      };

      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code, null));

      if (signal) {
        abortHandler = () => {
          cancelled = true;
          if (child?.pid) {
            void killProcessTree(child.pid);
          } else {
            try {
              child.kill();
            } catch {
              // ignore kill error
            }
          }
        };
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      timer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) {
          void killProcessTree(child.pid);
        } else {
          try {
            child.kill();
          } catch {
            // ignore kill error
          }
        }
      }, timeoutSec * 1000);

      child.stdin.on("error", () => {
        // Ignore EPIPE if process exits early
      });
      if (typeof stdinText === "string" && stdinText.length > 0) {
        child.stdin.write(stdinText, "utf8");
      }
      child.stdin.end();
    });
  } finally {
    try {
      fs.rmSync(lastMsgTmpPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

export function readSidecarHealth(stateDir = resolveStateDir()) {
  const { sidecarStatusPath } = getStatePaths(stateDir);
  const status = readJsonSafe(sidecarStatusPath);
  if (!status || typeof status !== "object") {
    return {
      active: false,
      stale: false,
      ageMs: null,
      status: null
    };
  }
  const updatedMs = Date.parse(status.updatedAt || "");
  const ageMs = Number.isFinite(updatedMs)
    ? Math.max(0, Date.now() - updatedMs)
    : null;
  const stale =
    status.stopped === true ||
    ageMs === null ||
    ageMs > SIDECAR_HEARTBEAT_STALE_MS;
  const alive = status.pid ? isPidAlive(status.pid) : !stale;
  const active = Boolean(
    !stale && alive && status.hasLsAddress && status.hasCsrfToken
  );
  return {
    active,
    stale,
    ageMs,
    status
  };
}

export function readMergedJob(stateDir, jobId) {
  const { jobsDir } = getStatePaths(stateDir);
  const jobPath = path.join(jobsDir, `${jobId}.json`);
  const notifyPath = path.join(jobsDir, `${jobId}.notify.json`);
  const job = readJsonSafe(jobPath);
  if (!job || typeof job !== "object") {
    return null;
  }
  const notify = readJsonSafe(notifyPath);
  const merged =
    notify && typeof notify === "object" ? { ...job, ...notify } : { ...job };
  if (
    merged.status === "running" &&
    merged.runner_pid &&
    !isPidAlive(merged.runner_pid)
  ) {
    merged.status = "stale";
    merged.error_summary =
      merged.error_summary || "Background runner process exited unexpectedly.";
  }
  return merged;
}
