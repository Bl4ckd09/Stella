import { describe, expect, it } from "vitest";
import {
  buildPrComment,
  buildSlackPayload,
  classifyFailure,
  DEFAULT_SLACK_CHANNEL,
  shouldSkipForRetryCap,
} from "../scripts/ci-autofix.mjs";

describe("classifyFailure", () => {
  it("classifies a safe npm audit fix failure", () => {
    const log = [
      "# npm audit report",
      "cross-spawn  7.0.0 - 7.1.0",
      "Severity: critical",
      "fix available via `npm audit fix`",
      "1 critical severity vulnerability",
    ].join("\n");

    const res = classifyFailure(log);
    expect(res.kind).toBe("npm_audit");
    expect(res.reason).toContain("npm audit fix");
  });

  it("refuses force-only breaking npm audit fixes", () => {
    const log = [
      "# npm audit report",
      "next  15.0.0",
      "Severity: high",
      "fix available via `npm audit fix --force`",
      "Will install next@16.0.0, which is a breaking change",
    ].join("\n");

    const res = classifyFailure(log);
    expect(res.kind).toBe("unfixable");
    expect(res.reason).toContain("--force");
  });

  it("classifies package-lock mismatch from npm ci", () => {
    const log = [
      "npm error code EUSAGE",
      "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
      "npm error Missing: cross-spawn@7.1.1 from lock file",
    ].join("\n");

    const res = classifyFailure(log);
    expect(res.kind).toBe("lockfile_sync");
  });

  it("classifies test and typecheck failures as unfixable and strips ANSI", () => {
    const log = [
      "\x1b[31mFAIL\x1b[0m test/relief.parity.test.ts",
      "AssertionError: expected 3782 to be 4000",
    ].join("\n");

    const res = classifyFailure(log);
    expect(res.kind).toBe("unfixable");
    expect(res.snippet).toContain("FAIL test/relief.parity.test.ts");
    expect(res.snippet).not.toContain("\x1b[");
  });
});

describe("shouldSkipForRetryCap", () => {
  it("enforces the retry cap on [autofix] commits", () => {
    expect(shouldSkipForRetryCap([], 2)).toEqual({ skip: false, attempts: 0 });
    expect(shouldSkipForRetryCap(["Add feature", "[autofix] Fix npm_audit"], 2)).toEqual({
      skip: false,
      attempts: 1,
    });
    expect(
      shouldSkipForRetryCap(["[autofix] Fix npm_audit", "[autofix] Fix lockfile_sync"], 2),
    ).toEqual({ skip: true, attempts: 2 });
    expect(
      shouldSkipForRetryCap(
        ["[autofix] Fix 1", "[autofix] Fix 2", "[autofix] Fix 3"],
        2,
      ),
    ).toEqual({ skip: true, attempts: 3 });
  });
});

describe("buildPrComment and buildSlackPayload", () => {
  it("formats a concise PR comment for fixed and escalated runs", () => {
    const fixed = buildPrComment({
      status: "fixed",
      kind: "npm_audit",
      reason: "Patched cross-spawn.",
      prNumber: "22",
      runUrl: "https://github.com/Bl4ckd09/Stella/actions/runs/1",
      attempts: 0,
      maxRetries: 2,
      commitSha: "abcdef1234567",
    });
    expect(fixed).toContain("[autofix] Fixed `npm_audit` on PR #22");
    expect(fixed).toContain("`abcdef1`");
    expect(fixed).not.toContain("—");

    const escalated = buildPrComment({
      status: "escalate",
      kind: "unfixable",
      reason: "Vitest failed.",
      prNumber: "22",
      runUrl: "https://github.com/Bl4ckd09/Stella/actions/runs/2",
      attempts: 2,
      maxRetries: 2,
      snippet: "FAIL test/a.test.ts",
    });
    expect(escalated).toContain("Manual review needed on PR #22");
    expect(escalated).toContain("FAIL test/a.test.ts");
  });

  it("targets #grokbot-alerts with repo, PR, and run links", () => {
    const payload = buildSlackPayload({
      repo: "Bl4ckd09/Stella",
      prNumber: "22",
      prUrl: "https://github.com/Bl4ckd09/Stella/pull/22",
      runUrl: "https://github.com/Bl4ckd09/Stella/actions/runs/2",
      kind: "unfixable",
      reason: "TypeScript error.",
      attempts: 1,
      maxRetries: 2,
    });
    expect(payload.channel).toBe(DEFAULT_SLACK_CHANNEL);
    expect(payload.text).toContain("[ci-autofix] PR #22 failed CI in Bl4ckd09/Stella");
    expect(payload.text).toContain("https://github.com/Bl4ckd09/Stella/pull/22");
  });
});
