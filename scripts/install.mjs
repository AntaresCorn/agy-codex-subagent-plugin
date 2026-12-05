import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(__dirname, "..");

const SKIP_NAMES = new Set([".git", ".gitignore", ".DS_Store", "Thumbs.db", "node_modules"]);

function parseArgs(argv) {
  let targetDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      targetDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    }
  }
  return {
    targetDir:
      targetDir ||
      path.join(os.homedir(), ".gemini", "config", "plugins", "codex-subagent")
  };
}

function syncTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const keepNames = new Set();

  for (const entry of srcEntries) {
    if (SKIP_NAMES.has(entry.name) || entry.name.endsWith(".tmp")) {
      continue;
    }
    keepNames.add(entry.name);
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      syncTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }

  for (const existing of fs.readdirSync(destDir, { withFileTypes: true })) {
    if (keepNames.has(existing.name)) {
      continue;
    }
    const stalePath = path.join(destDir, existing.name);
    try {
      fs.rmSync(stalePath, { recursive: true, force: true });
    } catch {
      // Ignore locked directories/files when updating an active plugin on Windows
    }
  }
}

function main() {
  const { targetDir } = parseArgs(process.argv.slice(2));
  const pluginManifest = JSON.parse(
    fs.readFileSync(path.join(SOURCE_ROOT, "plugin.json"), "utf8")
  );

  syncTree(SOURCE_ROOT, targetDir);

  console.log(
    `Installed ${pluginManifest.displayName || pluginManifest.name} v${pluginManifest.version || "1.0.0"} -> ${targetDir}`
  );
  console.log(
    "Next steps: reload/restart Antigravity so the plugin MCP server and codex-notifier sidecar start."
  );
}

main();
