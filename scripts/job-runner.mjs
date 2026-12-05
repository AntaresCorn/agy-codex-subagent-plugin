import fs from "node:fs";
import path from "node:path";
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureStateDirs,
  killProcessTree,
  readJsonSafe,
  resolveStateDir,
  runCodexProcess
} from "./codex-core.mjs";

const PREVIEW_MAX_CHARS = 4000;

function writeOutputFile(outputPath, result) {
  const headerLines = [
    `# Codex Job Output (${result.status})`,
    result.sessionId ? `- session_id: ${result.sessionId}` : null,
    result.model ? `- model: ${result.model}` : null,
    result.sandbox ? `- sandbox: ${result.sandbox}` : null,
    `- duration_ms: ${result.durationMs}`,
    ""
  ].filter((line) => line !== null);

  const body =
    result.formattedText || result.responseText || result.errorSummary || "";
  atomicWriteFileSync(outputPath, `${headerLines.join("\n")}\n${body}\n`);
}

function buildPreview(text) {
  const clean = typeof text === "string" ? text.trim() : "";
  if (clean.length <= PREVIEW_MAX_CHARS) {
    return { preview_text: clean, truncated: false };
  }
  return {
    preview_text: clean.slice(0, PREVIEW_MAX_CHARS),
    truncated: true
  };
}

async function main() {
  const jobId = process.argv[2]?.trim();
  if (!jobId) {
    process.stderr.write("Usage: node job-runner.mjs <job_id>\n");
    process.exit(2);
  }

  const stateDir = resolveStateDir();
  const paths = ensureStateDirs(stateDir);
  const specPath = path.join(paths.jobsDir, `${jobId}.spec.json`);
  const jobPath = path.join(paths.jobsDir, `${jobId}.json`);
  const outputPath = path.join(paths.jobsDir, `${jobId}.output.md`);
  const cancelPath = path.join(paths.jobsDir, `${jobId}.cancel`);

  const spec = readJsonSafe(specPath);
  if (!spec || typeof spec !== "object") {
    process.stderr.write(`Missing job spec: ${specPath}\n`);
    process.exit(1);
  }

  let jobState = readJsonSafe(jobPath) || {
    job_id: jobId,
    tool: spec.tool,
    label: spec.label || null,
    status: "running",
    started_at: new Date().toISOString()
  };

  const persistJob = (patch) => {
    jobState = {
      ...jobState,
      ...patch,
      updated_at: new Date().toISOString()
    };
    atomicWriteJsonSync(jobPath, jobState);
  };

  persistJob({
    runner_pid: process.pid,
    status: "running"
  });

  const abortController = new AbortController();
  const cancelOptions = { notify: true };

  const triggerCancel = () => {
    if (abortController.signal.aborted) {
      return;
    }
    const cancelData = readJsonSafe(cancelPath);
    if (
      cancelData &&
      typeof cancelData === "object" &&
      cancelData.notify === false
    ) {
      cancelOptions.notify = false;
    }
    abortController.abort();
  };

  if (fs.existsSync(cancelPath)) {
    triggerCancel();
  }

  const cancelPollTimer = setInterval(() => {
    if (fs.existsSync(cancelPath)) {
      triggerCancel();
    }
  }, 500);
  cancelPollTimer.unref?.();

  process.on("SIGTERM", triggerCancel);
  process.on("SIGINT", triggerCancel);

  let lastProgressWriteMs = 0;
  let lastProgressMsg = "";
  let result;

  try {
    result = await runCodexProcess({
      args: spec.args,
      cwd: spec.cwd,
      stdinText: spec.stdinText,
      timeoutSec: spec.timeoutSec,
      sandboxLabel: spec.sandboxLabel,
      modelLabel: spec.modelLabel,
      signal: abortController.signal,
      onSpawn: (codexPid) => {
        persistJob({ codex_pid: codexPid });
        if (abortController.signal.aborted && codexPid) {
          void killProcessTree(codexPid);
        }
      },
      onSessionId: (sessionId) => {
        persistJob({ session_id: sessionId });
      },
      onProgress: (count, message) => {
        const now = Date.now();
        if (now - lastProgressWriteMs >= 1000 || message !== lastProgressMsg) {
          lastProgressWriteMs = now;
          lastProgressMsg = message;
          persistJob({
            progress_count: count,
            last_progress: message
          });
        }
      }
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    result = {
      ok: false,
      status: abortController.signal.aborted ? "cancelled" : "failed",
      sessionId: jobState.session_id || null,
      responseText: "",
      formattedText: errMsg,
      errorSummary: errMsg,
      errors: [errMsg],
      exitCode: null,
      usage: null,
      sandbox: spec.sandboxLabel || null,
      model: spec.modelLabel || null,
      durationMs: Math.max(
        0,
        Date.now() - (Date.parse(jobState.started_at || "") || Date.now())
      )
    };
  } finally {
    clearInterval(cancelPollTimer);
  }

  writeOutputFile(outputPath, result);
  const outputBytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;

  const shouldNotify =
    Boolean(spec.notify_conversation_id) &&
    !(result.status === "cancelled" && cancelOptions.notify === false);

  const finishedAt = new Date().toISOString();

  persistJob({
    status: result.status,
    session_id: result.sessionId || jobState.session_id || null,
    finished_at: finishedAt,
    duration_ms: result.durationMs,
    usage: result.usage,
    exit_code: result.exitCode,
    error_summary: result.errorSummary,
    output_path: outputPath,
    output_bytes: outputBytes,
    notify_status: shouldNotify ? "queued" : "disabled"
  });

  if (shouldNotify) {
    const { preview_text, truncated } = buildPreview(
      result.responseText || result.formattedText || ""
    );
    const event = {
      job_id: jobId,
      tool: spec.tool,
      label: spec.label || null,
      status: result.status,
      conversation_id: spec.notify_conversation_id,
      notify_mode: spec.notify_mode || "agent",
      notify_model: spec.notify_model || null,
      session_id: result.sessionId || jobState.session_id || null,
      cwd: spec.cwd || null,
      model: result.model || spec.modelLabel || null,
      sandbox: result.sandbox || spec.sandboxLabel || null,
      duration_ms: result.durationMs,
      usage: result.usage || null,
      output_path: outputPath,
      error_summary: result.errorSummary || null,
      preview_text,
      truncated,
      attempts: 0,
      created_at: finishedAt
    };
    const eventPath = path.join(paths.outboxDir, `${Date.now()}-${jobId}.json`);
    atomicWriteJsonSync(eventPath, event);
  }

  process.exit(0);
}

void main().catch((err) => {
  process.stderr.write(
    `job-runner fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
