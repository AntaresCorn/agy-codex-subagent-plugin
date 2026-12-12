import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  atomicWriteJsonSync,
  buildCodexInvocation,
  buildCodexReplyInvocation,
  buildCodexReviewInvocation,
  DEFAULT_TIMEOUT_SEC,
  ensureStateDirs,
  isPidAlive,
  killProcessTree,
  readJsonSafe,
  readMergedJob,
  readSidecarHealth,
  resolveStateDir,
  runCodexProcess,
  validateConversationId,
  validateNotifyMode
} from "./codex-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOB_RUNNER_PATH = path.join(__dirname, "job-runner.mjs");

const SERVER_INSTRUCTIONS =
  "Use `codex` to delegate coding, analysis, or reasoning tasks to GPT via the local Codex CLI, `codex_reply` with `session_id` to continue a session, and `codex_review` for Git reviews. All three tools default to detached async execution (`async: true`): ALWAYS pass `notify_conversation_id` (your current Conversation ID) so the `codex-notifier` sidecar proactively pushes the result back via `agentapi send-message` — never poll `codex_job_status` in a loop. Use `codex_job_status` only to fetch full untruncated output or inspect jobs on demand, and `codex_job_cancel` to abort a running job. Pass `async: false` explicitly only when you intentionally want a short blocking synchronous call. Default `sandbox` is `read-only`; pass `workspace-write` when asking GPT to edit files.";

const ASYNC_PROPERTIES = {
  async: {
    type: "boolean",
    default: true,
    description:
      "Run in a detached background process and return immediately with job_id. Defaults to true; pass async: false explicitly for a blocking synchronous call."
  },
  notify_conversation_id: {
    type: "string",
    description:
      "Your current Antigravity Conversation ID. Pass this on every default/async call so the codex-notifier sidecar pushes the result back automatically via agentapi send-message instead of polling."
  },
  label: {
    type: "string",
    description:
      "Optional short human-readable label displayed in push notifications and job listings."
  },
  notify_mode: {
    type: "string",
    enum: ["agent", "user"],
    default: "agent",
    description:
      'Delivery mode for agentapi send-message: "agent" (default agent notification) or "user" (--as-user to trigger a model turn directly).'
  },
  notify_model: {
    type: "string",
    description:
      'Optional model override when notify_mode is "user" (e.g. flash, pro, flash_lite).'
  }
};

const REASONING_EFFORT_ENUM = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

const TOOLS = [
  {
    name: "codex",
    description:
      "Delegate a coding, analysis, or reasoning task to GPT via the local OpenAI Codex CLI. Defaults to detached async execution (`async: true`); pass `notify_conversation_id` for automatic push notification upon completion, or `async: false` for blocking synchronous execution.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Task instruction or question for the GPT subagent."
        },
        cwd: {
          type: "string",
          description: "Optional working directory path (-C <dir>) for Codex."
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "read-only",
          description:
            "Sandbox policy for shell commands. Defaults to read-only; pass workspace-write when asking GPT to edit files."
        },
        model: {
          type: "string",
          description:
            "Optional model override (-m <model>). Omit to use ~/.codex/config.toml default."
        },
        reasoning_effort: {
          type: "string",
          enum: REASONING_EFFORT_ENUM,
          description:
            "Optional reasoning effort override (-c model_reasoning_effort=<value>)."
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description:
            "Additional writable directories alongside the primary workspace (--add-dir)."
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional image file paths to attach (-i <file>)."
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description:
            "Run without persisting session files (--ephemeral). Keep false if you want to continue with codex_reply."
        },
        timeout_sec: {
          type: "number",
          default: DEFAULT_TIMEOUT_SEC,
          description: "Timeout in seconds (clamped to 10..3600)."
        },
        ...ASYNC_PROPERTIES
      }
    }
  },
  {
    name: "codex_reply",
    description:
      "Continue an existing GPT / Codex subagent session using its session_id. Defaults to detached async execution (`async: true`); pass `notify_conversation_id` for push notification, or `async: false` for synchronous execution.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["session_id", "prompt"],
      properties: {
        session_id: {
          type: "string",
          description:
            "The session_id returned by a previous codex or codex_reply call."
        },
        prompt: {
          type: "string",
          description: "Follow-up instruction or question."
        },
        cwd: {
          type: "string",
          description: "Optional working directory for the resumed session."
        },
        model: {
          type: "string",
          description: "Optional model override (-m <model>)."
        },
        reasoning_effort: {
          type: "string",
          enum: REASONING_EFFORT_ENUM,
          description:
            "Optional reasoning effort override (-c model_reasoning_effort=<value>)."
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description:
            'Optional sandbox mode override (-c sandbox_mode="<sandbox>").'
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional image file paths to attach (-i <file>)."
        },
        timeout_sec: {
          type: "number",
          default: DEFAULT_TIMEOUT_SEC,
          description: "Timeout in seconds (clamped to 10..3600)."
        },
        ...ASYNC_PROPERTIES
      }
    }
  },
  {
    name: "codex_review",
    description:
      "Run a GPT code review on a Git repository via `codex exec review`. Defaults to detached async execution (`async: true`); pass `notify_conversation_id` for push notification, or `async: false` for synchronous execution.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cwd: {
          type: "string",
          description: "Git repository directory to review."
        },
        uncommitted: {
          type: "boolean",
          description:
            "Review staged, unstaged, and untracked changes (--uncommitted)."
        },
        base: {
          type: "string",
          description: "Review changes against the given base branch (--base)."
        },
        commit: {
          type: "string",
          description: "Review changes introduced by a commit SHA (--commit)."
        },
        title: {
          type: "string",
          description:
            "Optional title to display in the review summary (--title)."
        },
        prompt: {
          type: "string",
          description: "Custom review instructions."
        },
        model: {
          type: "string",
          description: "Optional model override (-m <model>)."
        },
        reasoning_effort: {
          type: "string",
          enum: REASONING_EFFORT_ENUM,
          description:
            "Optional reasoning effort override (-c model_reasoning_effort=<value>)."
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description: "Run without persisting session files (--ephemeral)."
        },
        timeout_sec: {
          type: "number",
          default: DEFAULT_TIMEOUT_SEC,
          description: "Timeout in seconds (clamped to 10..3600)."
        },
        ...ASYNC_PROPERTIES
      }
    }
  },
  {
    name: "codex_job_status",
    description:
      "Inspect async Codex background jobs or fetch full untruncated output after receiving a push notification. Do NOT call in a polling loop when notify_conversation_id was provided.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: {
          type: "string",
          description:
            "Specific job_id to inspect. Omit to list recent background jobs."
        },
        include_output: {
          type: "boolean",
          default: true,
          description:
            "When job_id is provided and finished, include full output text from output_path."
        },
        limit: {
          type: "number",
          default: 20,
          description:
            "Maximum recent jobs to list when job_id is omitted (clamped to 1..100)."
        }
      }
    }
  },
  {
    name: "codex_job_cancel",
    description:
      "Cancel a running async Codex background job and terminate its child process tree.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "The job_id to cancel."
        },
        notify: {
          type: "boolean",
          default: true,
          description:
            "Whether to still send a cancellation push notification if notify_conversation_id was configured."
        }
      }
    }
  }
];

const inFlightSyncRequests = new Map();

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) {
    err.data = data;
  }
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

function sendProgress(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) {
    return;
  }
  sendMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress,
      message
    }
  });
}

function validateJobId(jobId) {
  if (typeof jobId !== "string" || !jobId.trim()) {
    throw new Error("`job_id` must be a non-empty string.");
  }
  const clean = jobId.trim();
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(clean)) {
    throw new Error("`job_id` contains invalid characters.");
  }
  return clean;
}

function parseAsyncOptions(params) {
  const notifyConversationId = validateConversationId(
    params.notify_conversation_id
  );
  const notifyMode = validateNotifyMode(params.notify_mode);
  const notifyModel =
    typeof params.notify_model === "string" && params.notify_model.trim()
      ? params.notify_model.trim()
      : null;
  if (notifyModel && notifyMode !== "user") {
    throw new Error('`notify_model` is only valid when `notify_mode` is "user".');
  }

  let label = null;
  if (params.label !== undefined && params.label !== null) {
    if (typeof params.label !== "string" || !params.label.trim()) {
      throw new Error("`label` must be a non-empty string when provided.");
    }
    label = params.label.trim().slice(0, 120);
  }

  const isAsync = params.async !== undefined ? Boolean(params.async) : true;

  return {
    isAsync,
    notifyConversationId: notifyConversationId || null,
    notifyMode,
    notifyModel,
    label
  };
}

function launchAsyncJob(invocation, asyncOpts) {
  const stateDir = resolveStateDir();
  const paths = ensureStateDirs(stateDir);
  const jobId = `codex_${crypto.randomBytes(6).toString("hex")}`;
  const specPath = path.join(paths.jobsDir, `${jobId}.spec.json`);
  const jobPath = path.join(paths.jobsDir, `${jobId}.json`);
  const outputPath = path.join(paths.jobsDir, `${jobId}.output.md`);
  const startedAt = new Date().toISOString();

  const spec = {
    job_id: jobId,
    tool: invocation.tool,
    label: asyncOpts.label,
    args: invocation.args,
    cwd: invocation.cwd || null,
    stdinText: invocation.stdinText,
    timeoutSec: invocation.timeoutSec,
    sandboxLabel: invocation.sandboxLabel || null,
    modelLabel: invocation.modelLabel || null,
    notify_conversation_id: asyncOpts.notifyConversationId,
    notify_mode: asyncOpts.notifyMode,
    notify_model: asyncOpts.notifyModel,
    created_at: startedAt
  };

  const initialJob = {
    job_id: jobId,
    tool: invocation.tool,
    label: asyncOpts.label,
    status: "running",
    cwd: invocation.cwd || null,
    sandbox: invocation.sandboxLabel || null,
    model: invocation.modelLabel || null,
    timeout_sec: invocation.timeoutSec,
    notify_conversation_id: asyncOpts.notifyConversationId,
    notify_mode: asyncOpts.notifyMode,
    notify_status: asyncOpts.notifyConversationId ? "pending" : "disabled",
    runner_pid: null,
    codex_pid: null,
    session_id: null,
    progress_count: 0,
    last_progress: "Queued background worker",
    started_at: startedAt,
    updated_at: startedAt,
    finished_at: null,
    output_path: outputPath
  };

  atomicWriteJsonSync(specPath, spec);
  atomicWriteJsonSync(jobPath, initialJob);

  const child = spawn(process.execPath, [JOB_RUNNER_PATH, jobId], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      CODEX_SUBAGENT_STATE_DIR: stateDir
    }
  });
  child.unref();

  const sidecarHealth = readSidecarHealth(stateDir);
  const payload = {
    ok: true,
    job_id: jobId,
    status: "running",
    tool: invocation.tool,
    label: asyncOpts.label,
    runner_pid: child.pid || null,
    notify_conversation_id: asyncOpts.notifyConversationId,
    notify_mode: asyncOpts.notifyMode,
    sidecar_active: sidecarHealth.active,
    output_path: outputPath,
    instruction: asyncOpts.notifyConversationId
      ? sidecarHealth.active
        ? "Started in background. Do NOT poll — wait for the push notification from codex-notifier."
        : "Started in background, but codex-notifier sidecar heartbeat is not active yet. Enable/restart Antigravity to receive push notifications, or inspect later with codex_job_status."
      : "Started in background without notify_conversation_id (pass notify_conversation_id next time to receive automatic push notifications). Inspect later with codex_job_status."
  };

  if (asyncOpts.notifyConversationId && !sidecarHealth.active) {
    payload.sidecar_warning = sidecarHealth.status
      ? `Sidecar heartbeat stale or missing credentials (ageMs=${sidecarHealth.ageMs}).`
      : "codex-notifier sidecar has not written sidecar-status.json yet.";
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}

async function runSyncInvocation(invocation, progressToken, signal) {
  const result = await runCodexProcess({
    args: invocation.args,
    cwd: invocation.cwd,
    stdinText: invocation.stdinText,
    timeoutSec: invocation.timeoutSec,
    sandboxLabel: invocation.sandboxLabel,
    modelLabel: invocation.modelLabel,
    signal,
    onProgress: (count, message) => sendProgress(progressToken, count, message)
  });

  return {
    content: [
      {
        type: "text",
        text: result.formattedText
      }
    ],
    ...(result.ok ? {} : { isError: true })
  };
}

async function handleCodexLike(buildFn, params, progressToken, signal) {
  const invocation = buildFn(params);
  const asyncOpts = parseAsyncOptions(params);
  if (asyncOpts.isAsync) {
    return launchAsyncJob(invocation, asyncOpts);
  }
  return runSyncInvocation(invocation, progressToken, signal);
}

async function handleJobStatus(params) {
  const stateDir = resolveStateDir();
  const paths = ensureStateDirs(stateDir);
  const sidecarHealth = readSidecarHealth(stateDir);

  if (params.job_id !== undefined && params.job_id !== null) {
    const jobId = validateJobId(params.job_id);
    const job = readMergedJob(stateDir, jobId);
    if (!job) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: false,
                error: `Job not found: ${jobId}`
              },
              null,
              2
            )
          }
        ],
        isError: true
      };
    }

    const includeOutput = params.include_output !== false;
    let outputText;
    if (
      includeOutput &&
      job.status !== "running" &&
      job.output_path &&
      fs.existsSync(job.output_path)
    ) {
      try {
        outputText = fs.readFileSync(job.output_path, "utf8");
      } catch {
        outputText = undefined;
      }
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              job,
              sidecar_active: sidecarHealth.active,
              sidecar_health: sidecarHealth,
              ...(outputText !== undefined ? { output: outputText } : {})
            },
            null,
            2
          )
        }
      ]
    };
  }

  const rawLimit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.round(params.limit)
      : 20;
  const limit = Math.max(1, Math.min(100, rawLimit));

  const entries = fs
    .readdirSync(paths.jobsDir)
    .filter(
      (name) =>
        name.endsWith(".json") &&
        !name.endsWith(".spec.json") &&
        !name.endsWith(".notify.json")
    );

  const jobs = [];
  for (const name of entries) {
    const jobId = name.slice(0, -".json".length);
    const job = readMergedJob(stateDir, jobId);
    if (job) {
      jobs.push(job);
    }
  }

  jobs.sort((a, b) => {
    const ta = Date.parse(a.started_at || "") || 0;
    const tb = Date.parse(b.started_at || "") || 0;
    return tb - ta;
  });

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: true,
            total: jobs.length,
            jobs: jobs.slice(0, limit),
            sidecar_active: sidecarHealth.active,
            sidecar_health: sidecarHealth
          },
          null,
          2
        )
      }
    ]
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleJobCancel(params) {
  const jobId = validateJobId(params.job_id);
  const notify = params.notify !== false;
  const stateDir = resolveStateDir();
  const paths = ensureStateDirs(stateDir);
  const jobPath = path.join(paths.jobsDir, `${jobId}.json`);
  const cancelPath = path.join(paths.jobsDir, `${jobId}.cancel`);

  const existing = readMergedJob(stateDir, jobId);
  if (!existing) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              error: `Job not found: ${jobId}`
            },
            null,
            2
          )
        }
      ],
      isError: true
    };
  }

  if (existing.status !== "running") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              job_id: jobId,
              status: existing.status,
              already_finished: true,
              job: existing
            },
            null,
            2
          )
        }
      ]
    };
  }

  atomicWriteJsonSync(cancelPath, {
    requested_at: new Date().toISOString(),
    notify
  });

  if (existing.codex_pid && isPidAlive(existing.codex_pid)) {
    await killProcessTree(existing.codex_pid);
  }

  let latest = existing;
  for (let i = 0; i < 5; i += 1) {
    await sleep(200);
    const refreshed = readJsonSafe(jobPath);
    if (refreshed && refreshed.status !== "running") {
      latest = readMergedJob(stateDir, jobId) || refreshed;
      break;
    }
  }

  if (latest.status === "running") {
    if (latest.runner_pid && isPidAlive(latest.runner_pid)) {
      await killProcessTree(latest.runner_pid);
    }
    const cancelledJob = {
      ...latest,
      status: "cancelled",
      finished_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      error_summary: "Cancelled via codex_job_cancel."
    };
    atomicWriteJsonSync(jobPath, cancelledJob);
    latest = cancelledJob;
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: true,
            job_id: jobId,
            status: latest.status,
            job: latest
          },
          null,
          2
        )
      }
    ]
  };
}

async function handleRequest(msg) {
  const hasId =
    Object.prototype.hasOwnProperty.call(msg, "id") &&
    msg.id !== undefined &&
    msg.id !== null;

  const { id, method, params } = msg;

  if (!hasId) {
    if (method === "notifications/cancelled") {
      const reqId = params?.requestId;
      const controller = inFlightSyncRequests.get(reqId);
      if (controller) {
        try {
          controller.abort(new Error(params?.reason || "Cancelled by client"));
        } catch {
          // ignore abort failure
        }
      }
    }
    return;
  }

  switch (method) {
    case "initialize": {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion =
        typeof requestedVersion === "string" && requestedVersion.startsWith("202")
          ? requestedVersion
          : "2025-03-26";

      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: "codex-subagent",
          version: "2.1.0"
        },
        instructions: SERVER_INSTRUCTIONS
      });
      return;
    }

    case "ping": {
      sendResult(id, {});
      return;
    }

    case "tools/list": {
      sendResult(id, { tools: TOOLS });
      return;
    }

    case "tools/call": {
      const toolName = params?.name;
      const args =
        params?.arguments && typeof params.arguments === "object"
          ? params.arguments
          : {};
      const progressToken = params?._meta?.progressToken;
      const controller = new AbortController();
      inFlightSyncRequests.set(id, controller);

      try {
        let result;
        if (toolName === "codex") {
          result = await handleCodexLike(
            buildCodexInvocation,
            args,
            progressToken,
            controller.signal
          );
        } else if (toolName === "codex_reply") {
          result = await handleCodexLike(
            buildCodexReplyInvocation,
            args,
            progressToken,
            controller.signal
          );
        } else if (toolName === "codex_review") {
          result = await handleCodexLike(
            buildCodexReviewInvocation,
            args,
            progressToken,
            controller.signal
          );
        } else if (toolName === "codex_job_status") {
          result = await handleJobStatus(args);
        } else if (toolName === "codex_job_cancel") {
          result = await handleJobCancel(args);
        } else {
          sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
          return;
        }
        sendResult(id, result);
      } catch (err) {
        sendResult(id, {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err)
            }
          ],
          isError: true
        });
      } finally {
        inFlightSyncRequests.delete(id);
      }
      return;
    }

    default: {
      sendError(id, -32601, `Method not found: ${String(method)}`);
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }

  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }

  void handleRequest(msg).catch((err) => {
    if (msg.id !== undefined && msg.id !== null) {
      sendError(
        msg.id,
        -32603,
        err instanceof Error ? err.message : String(err)
      );
    }
  });
});

function abortSyncRequestsOnExit() {
  for (const controller of inFlightSyncRequests.values()) {
    try {
      controller.abort(new Error("MCP server shutting down"));
    } catch {
      // ignore abort failure
    }
  }
}

rl.on("close", abortSyncRequestsOnExit);
process.on("SIGTERM", abortSyncRequestsOnExit);
process.on("SIGINT", abortSyncRequestsOnExit);
