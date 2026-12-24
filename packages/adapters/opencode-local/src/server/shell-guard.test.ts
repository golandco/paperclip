import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OPENCODE_SHELL_GUARD_DEFAULT_TIMEOUT_SEC,
  openCodeShellGuardWrapper,
  prepareOpenCodeShellGuard,
  type OpenCodeShellGuard,
} from "./shell-guard.js";

const roots: string[] = [];
const cleanup = async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
};
afterEach(cleanup);

async function temporaryRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-shell-guard-"));
  roots.push(root);
  return root;
}

function run(guard: OpenCodeShellGuard, command: string, timeoutMs = 8_000) {
  const started = Date.now();
  const result = spawnSync(guard.shell, ["-c", command], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, PATH: process.env.PATH },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
    elapsedMs: Date.now() - started,
  };
}

describe("OpenCode bounded shell guard", () => {
  it("keeps ordinary commands and their exit status", async () => {
    const root = await temporaryRoot();
    const guard = await prepareOpenCodeShellGuard({
      directory: path.join(root, "guard"),
      environment: process.env,
      timeoutSec: 1,
    });
    const result = run(guard, "printf ok; exit 7");
    expect(result.status).toBe(7);
    expect(result.stdout).toBe("ok");
  });

  it("skips a FIFO during recursive grep while still finding regular files", async () => {
    const root = await temporaryRoot();
    const fifo = path.join(root, "fifo");
    await fs.writeFile(path.join(root, "regular.txt"), "needle in a regular file\n");
    spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    const guard = await prepareOpenCodeShellGuard({
      directory: path.join(root, "guard"),
      environment: process.env,
      timeoutSec: 1,
    });
    expect(guard.grepSkipDevices).toBe(true);
    const result = run(guard, `grep -R needle ${JSON.stringify(root)}`);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("regular.txt:needle in a regular file");
    expect(result.stderr).not.toContain("bounded command timeout");
  });

  it("kills a command blocked on a FIFO after the bounded timeout and leaves the guard usable", async () => {
    const root = await temporaryRoot();
    const fifo = path.join(root, "blocked-fifo");
    const pidFile = path.join(root, "child.pid");
    spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    const guard = await prepareOpenCodeShellGuard({
      directory: path.join(root, "guard"),
      environment: process.env,
      timeoutSec: 1,
    });
    const result = run(guard, `sh -c 'echo $$ > ${JSON.stringify(pidFile)}; cat ${JSON.stringify(fifo)}'`);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(124);
    expect(result.stderr).toContain("Paperclip stopped this shell command after 1s (bounded command timeout)");
    expect(result.elapsedMs).toBeLessThan(5_000);
    // The blocked process group is gone; OpenCode's next shell command can run.
    const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    await expect(async () => process.kill(pid, 0)).rejects.toMatchObject({ code: "ESRCH" });
    const followUp = run(guard, "printf after-timeout");
    expect(followUp.status).toBe(0);
    expect(followUp.stdout).toBe("after-timeout");
  });

  it("keeps the operator BASH_ENV active while retaining the grep guard on PATH", async () => {
    const root = await temporaryRoot();
    const operatorEnv = path.join(root, "operator-bash-env.sh");
    await fs.writeFile(operatorEnv, "export PAPERCLIP_TEST_OPERATOR_ENV=kept\nPATH=/usr/bin:/bin\nexport PATH\n");
    const guard = await prepareOpenCodeShellGuard({
      directory: path.join(root, "guard"),
      environment: process.env,
      timeoutSec: 1,
    });
    const result = spawnSync(guard.shell, ["-c", "printf '%s:' \"$PAPERCLIP_TEST_OPERATOR_ENV\"; command -v grep"], {
      encoding: "utf8",
      timeout: 8_000,
      env: { ...process.env, BASH_ENV: operatorEnv },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("kept:");
    expect(result.stdout).toContain(path.join(guard.guardDirectory, "bin", "grep"));
  });

  it("uses a bounded default substantially longer than a single diagnostic but shorter than the old multi-hour hangs", () => {
    expect(OPENCODE_SHELL_GUARD_DEFAULT_TIMEOUT_SEC).toBe(600);
  });

  it("prints a timeout diagnostic only for timeout statuses", () => {
    const wrapper = openCodeShellGuardWrapper({
      realShell: "/bin/sh",
      timeoutPath: "/usr/bin/timeout",
      timeoutSec: 2,
    });
    expect(wrapper).toContain("bounded command timeout");
    expect(wrapper).toContain("--kill-after=5s 2s '/bin/sh'");
  });
});
