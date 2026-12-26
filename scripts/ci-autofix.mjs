import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP_PREFIX_RE = /^(?:[^\t]+\t[^\t]+\t)?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s*/;

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_SLACK_CHANNEL = "C0CHF2S6Q2K";

function cleanLogLines(logText) {
  return String(logText ?? "")
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP_PREFIX_RE, "").trimEnd());
}

function extractSnippet(lines, maxChars = 600) {
  const errorIndex = lines.findIndex((line) =>
    /##\[error\]|npm error|ERR!|FAIL |AssertionError|error TS\d+|SyntaxError|TypeError/i.test(line),
  );
  const start = errorIndex >= 0 ? Math.max(0, errorIndex - 6) : Math.max(0, lines.length - 12);
  const end = errorIndex >= 0 ? Math.min(lines.length, errorIndex + 6) : lines.length;
  const joined = lines
    .slice(start, end)
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 3)}...`;
}

export function classifyFailure(logText) {
  const lines = cleanLogLines(logText);
  const clean = lines.join("\n");
  const snippet = extractSnippet(lines);

  const hasAuditHeader =
    /# npm audit report/i.test(clean) ||
    /\b\d+\s+(?:high|critical)\s+severity\s+vulnerabilit(?:y|ies)\b/i.test(clean);
  const hasSafeAuditFix = /fix available via `npm audit fix`(?![\s\S]{0,12}--force)/i.test(clean);
  const hasForceOnlyFix = /npm audit fix --force/i.test(clean) && !hasSafeAuditFix;

  if (hasAuditHeader && hasSafeAuditFix && !hasForceOnlyFix) {
    return {
      kind: "npm_audit",
      reason: "npm audit reported a high or critical advisory with a safe npm audit fix.",
      snippet,
    };
  }

  const hasLockfileMismatch =
    /can only install packages when your package\.json and package-lock\.json/i.test(clean) ||
    /Missing:\s+.+\s+from lock file/i.test(clean) ||
    /Invalid:\s+lock file's/i.test(clean);

  if (hasLockfileMismatch) {
    return {
      kind: "lockfile_sync",
      reason: "npm ci failed because package-lock.json is out of sync with package.json.",
      snippet,
    };
  }

  return {
    kind: "unfixable",
    reason: hasForceOnlyFix
      ? "npm audit requires --force (breaking change), so auto-fix skipped it."
      : "CI failed on a test, typecheck, build, or unknown step that needs manual review.",
    snippet,
  };
}

export function shouldSkipForRetryCap(commitSubjects, maxRetries = DEFAULT_MAX_RETRIES) {
  const subjects = Array.isArray(commitSubjects) ? commitSubjects : [];
  const attempts = subjects.filter((s) => String(s).trim().startsWith("[autofix]")).length;
  return { skip: attempts >= maxRetries, attempts };
}

export function buildPrComment({
  status,
  kind,
  reason,
  prNumber,
  runUrl,
  attempts = 0,
  maxRetries = DEFAULT_MAX_RETRIES,
  commitSha = "",
  snippet = "",
}) {
  const lines = [];
  if (status === "fixed") {
    lines.push(`### [autofix] Fixed \`${kind}\` on PR #${prNumber}`);
    lines.push("");
    lines.push(`- Cause: ${reason}`);
    if (commitSha) lines.push(`- Commit: \`${commitSha.slice(0, 7)}\``);
    lines.push(`- Attempts used: ${attempts + 1} of ${maxRetries}`);
    if (runUrl) lines.push(`- Failed run: ${runUrl}`);
    lines.push("- Verified: `npm audit --audit-level=high`, `npm test`, and `tsc --noEmit` passed.");
    return lines.join("\n");
  }

  lines.push(`### [autofix] Manual review needed on PR #${prNumber}`);
  lines.push("");
  lines.push(`- Classification: \`${kind}\``);
  lines.push(`- Reason: ${reason}`);
  lines.push(`- Auto-fix attempts on PR: ${attempts} of ${maxRetries}`);
  if (runUrl) lines.push(`- Failed run: ${runUrl}`);
  if (snippet) {
    lines.push("");
    lines.push("```text");
    lines.push(snippet);
    lines.push("```");
  }
  return lines.join("\n");
}

export function buildSlackPayload({
  channel = DEFAULT_SLACK_CHANNEL,
  repo,
  prNumber,
  prUrl,
  runUrl,
  kind,
  reason,
  attempts = 0,
  maxRetries = DEFAULT_MAX_RETRIES,
  snippet = "",
}) {
  const parts = [
    `[ci-autofix] PR #${prNumber} failed CI in ${repo}`,
    `Classification: ${kind} (attempts ${attempts}/${maxRetries})`,
    `Reason: ${reason}`,
  ];
  if (prUrl) parts.push(`PR: ${prUrl}`);
  if (runUrl) parts.push(`Run: ${runUrl}`);
  if (snippet) parts.push(`Log:\n${snippet.slice(0, 350)}`);
  return { channel, text: parts.join("\n") };
}

function writeGithubOutput(filePath, values) {
  if (!filePath) return;
  for (const [key, rawValue] of Object.entries(values)) {
    const val = String(rawValue ?? "");
    if (val.includes("\n")) {
      const delimiter = `EOF_${key}_${Date.now()}`;
      appendFileSync(filePath, `${key}<<${delimiter}\n${val}\n${delimiter}\n`);
    } else {
      appendFileSync(filePath, `${key}=${val}\n`);
    }
  }
}

function readCommitSubjects(baseSha, headSha) {
  if (!baseSha || !headSha) return [];
  try {
    const out = execFileSync("git", ["log", "--format=%s", `${baseSha}..${headSha}`], {
      encoding: "utf8",
    });
    return out.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

async function sendSlackNotification(payload) {
  const botToken = process.env.SLACK_BOT_TOKEN;
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;

  if (botToken) {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(`Slack chat.postMessage failed: ${data.error || res.status}`);
    }
    return "bot_token";
  }

  if (webhookUrl) {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: payload.text }),
    });
    if (!res.ok) {
      throw new Error(`Slack webhook failed: HTTP ${res.status}`);
    }
    return "webhook";
  }

  console.log("Slack skipped: neither SLACK_BOT_TOKEN nor SLACK_WEBHOOK_URL is set.");
  return "skipped";
}

async function runCli(argv) {
  const maxRetries = Number(process.env.MAX_RETRIES || DEFAULT_MAX_RETRIES);
  const prNumber = process.env.PR_NUMBER || "";
  const prUrl = process.env.PR_URL || "";
  const runUrl = process.env.RUN_URL || "";
  const repo = process.env.REPO || "";
  const channel = process.env.SLACK_CHANNEL || DEFAULT_SLACK_CHANNEL;

  if (argv.includes("--notify-slack")) {
    const payload = buildSlackPayload({
      channel,
      repo,
      prNumber,
      prUrl,
      runUrl,
      kind: process.env.FAILURE_KIND || "unfixable",
      reason: process.env.FAILURE_REASON || "CI failed on PR.",
      attempts: Number(process.env.ATTEMPTS || 0),
      maxRetries,
      snippet: process.env.FAILURE_SNIPPET || "",
    });
    await sendSlackNotification(payload);
    return;
  }

  if (argv.includes("--format-comment")) {
    const comment = buildPrComment({
      status: process.env.FIX_STATUS || "escalate",
      kind: process.env.FAILURE_KIND || "unfixable",
      reason: process.env.FAILURE_REASON || "CI failed on PR.",
      prNumber,
      runUrl,
      attempts: Number(process.env.ATTEMPTS || 0),
      maxRetries,
      commitSha: process.env.FIX_COMMIT_SHA || "",
      snippet: process.env.FAILURE_SNIPPET || "",
    });
    process.stdout.write(comment);
    return;
  }

  const logFile = process.env.CI_LOG_FILE;
  const logText = logFile ? readFileSync(logFile, "utf8") : "";
  const subjects = readCommitSubjects(process.env.BASE_SHA, process.env.HEAD_SHA);
  const retry = shouldSkipForRetryCap(subjects, maxRetries);
  const classified = classifyFailure(logText);

  let action = "escalate";
  let reason = classified.reason;

  if (retry.skip) {
    action = "escalate";
    reason = `Retry cap reached (${retry.attempts}/${maxRetries} [autofix] commits on this PR).`;
  } else if (classified.kind === "npm_audit" || classified.kind === "lockfile_sync") {
    action = "fix";
  }

  const result = {
    action,
    kind: classified.kind,
    reason,
    attempts: String(retry.attempts),
    snippet: classified.snippet,
  };

  writeGithubOutput(process.env.GITHUB_OUTPUT, result);
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
