import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Bounded shell protection for OpenCode's Bash tool.
 *
 * OpenCode can invoke an arbitrary configured shell executable. We point it at
 * a small POSIX wrapper that:
 * - enforces a per-command timeout (and kills the command's process group, so
 *   local/SSH diagnostics cannot hold an agent turn open for hours);
 * - prepends a `grep` shim that passes GNU grep's `--devices=skip`, so a
 *   recursive `grep -R` never opens a FIFO/device/socket by default.
 *
 * Normal commands keep their semantics and exit status. The wrapper is local
 * to the prepared runtime config; remote runs keep their existing config.
 */
export const OPENCODE_SHELL_GUARD_DEFAULT_TIMEOUT_SEC = 600;
export const OPENCODE_SHELL_GUARD_KILL_AFTER_SEC = 5;

export interface OpenCodeShellGuardInput {
  directory: string;
  environment: NodeJS.ProcessEnv | Record<string, string | undefined>;
  configuredShell?: string | null;
  timeoutSec?: number;
  platform?: NodeJS.Platform;
}

export interface OpenCodeShellGuard {
  shell: string;
  guardDirectory: string;
  timeoutSec: number;
  timeoutEnforced: boolean;
  grepSkipDevices: boolean;
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(
  name: string,
  environment: NodeJS.ProcessEnv | Record<string, string | undefined>,
  fallbacks: readonly string[] = [],
): string | null {
  for (const directory of String(environment.PATH ?? "").split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, name);
    if (executable(candidate)) return candidate;
  }
  return fallbacks.find(executable) ?? null;
}

export function openCodeDefaultShell(
  environment: NodeJS.ProcessEnv | Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin" && executable("/bin/zsh")) return "/bin/zsh";
  return findExecutable("bash", environment, ["/bin/bash", "/usr/bin/bash"])
    ?? findExecutable("sh", environment, ["/bin/sh", "/usr/bin/sh"])
    ?? "/bin/sh";
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** GNU grep's `--devices=skip` is the exact switch that avoids reading FIFOs/devices on recursion. */
function supportsGrepSkipDevices(grep: string): boolean {
  const probe = spawnSync(grep, ["--devices=skip", "--version"], {
    encoding: "utf8",
    timeout: 2_000,
  });
  return probe.status === 0;
}

export function openCodeShellGuardWrapper(input: {
  realShell: string;
  timeoutPath: string | null;
  timeoutSec: number;
  killAfterSec?: number;
}): string {
  const killAfterSec = input.killAfterSec ?? OPENCODE_SHELL_GUARD_KILL_AFTER_SEC;
  const execution = input.timeoutPath
    ? `${quote(input.timeoutPath)} --kill-after=${killAfterSec}s ${input.timeoutSec}s ${quote(input.realShell)} "$@"`
    : `${quote(input.realShell)} "$@"`;
  const timeoutStatus = input.timeoutPath
    ? `code=$?
if [ "$code" -eq 124 ] || [ "$code" -eq 137 ]; then
  printf '%s\\n' "Paperclip stopped this shell command after ${input.timeoutSec}s (bounded command timeout). Narrow the paths or use a smaller bounded command." >&2
fi`
    : `code=$?`;
  return `#!/bin/sh
guard_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 126
if [ -d "$guard_dir/bin" ]; then
  PATH="$guard_dir/bin\${PATH:+:$PATH}"
  export PATH
fi
# Bash non-interactive shells source BASH_ENV, and the managed runtime launcher
# replaces PATH there. Route BASH_ENV through our guard so the grep shim stays
# first while still honoring the operator's original startup file.
if [ -n "\${BASH_ENV:-}" ] && [ "$BASH_ENV" != "$guard_dir/bash-env" ]; then
  PAPERCLIP_SHELL_GUARD_ORIGINAL_BASH_ENV=$BASH_ENV
  export PAPERCLIP_SHELL_GUARD_ORIGINAL_BASH_ENV
fi
if [ -f "$guard_dir/bash-env" ]; then
  BASH_ENV="$guard_dir/bash-env"
  export BASH_ENV
fi
${execution}
${timeoutStatus}
exit "$code"
`;
}

/** Sourced by the guarded bash. Re-prepend our shim PATH after any operator BASH_ENV. */
export function openCodeShellGuardBashEnv(): string {
  return `# Paperclip bounded shell guard. Keeps operator BASH_ENV semantics, then
# restores the guard grep shim ahead of the managed runtime PATH.
guard_dir=$(CDPATH= cd -- "$(dirname -- "$\{BASH_SOURCE[0]}")" && pwd)
orig="\${PAPERCLIP_SHELL_GUARD_ORIGINAL_BASH_ENV:-}"
if [ -n "$orig" ] && [ "$orig" != "$guard_dir/bash-env" ] && [ -r "$orig" ]; then
  . "$orig"
fi
if [ -d "$guard_dir/bin" ]; then
  PATH="$guard_dir/bin\${PATH:+:$PATH}"
  export PATH
fi
`;
}

/** Write the bounded shell wrapper and optional GNU grep guard inside a runtime-owned directory. */
export async function prepareOpenCodeShellGuard(
  input: OpenCodeShellGuardInput,
): Promise<OpenCodeShellGuard> {
  const environment = input.environment;
  const configured = typeof input.configuredShell === "string" ? input.configuredShell.trim() : "";
  // Never wrap our own wrapper if a copied config already references one.
  const realShell = configured && !configured.includes("paperclip-shell-guard")
    ? configured
    : openCodeDefaultShell(environment, input.platform);
  if (!realShell) throw new Error("OpenCode shell guard could not resolve a real shell");
  const timeoutSec = Number.isSafeInteger(input.timeoutSec) && input.timeoutSec! > 0
    ? input.timeoutSec!
    : OPENCODE_SHELL_GUARD_DEFAULT_TIMEOUT_SEC;
  const timeoutPath = findExecutable("timeout", environment, ["/usr/bin/timeout", "/bin/timeout"]);
  const grepPath = findExecutable("grep", environment, ["/usr/bin/grep", "/bin/grep"]);
  const grepSkipDevices = Boolean(grepPath && supportsGrepSkipDevices(grepPath));

  const guardDirectory = path.resolve(input.directory);
  const binDirectory = path.join(guardDirectory, "bin");
  const shellPath = path.join(guardDirectory, "shell");
  await fs.rm(guardDirectory, { recursive: true, force: true });
  await fs.mkdir(binDirectory, { recursive: true, mode: 0o700 });
  if (grepSkipDevices && grepPath) {
    await fs.writeFile(
      path.join(binDirectory, "grep"),
      `#!/bin/sh\nexec ${quote(grepPath)} --devices=skip "$@"\n`,
      { mode: 0o700 },
    );
    await fs.chmod(path.join(binDirectory, "grep"), 0o700);
  }
  const bashEnvPath = path.join(guardDirectory, "bash-env");
  await fs.writeFile(bashEnvPath, openCodeShellGuardBashEnv(), { mode: 0o600 });
  await fs.chmod(bashEnvPath, 0o600);
  await fs.writeFile(
    shellPath,
    openCodeShellGuardWrapper({ realShell, timeoutPath, timeoutSec }),
    { mode: 0o700 },
  );
  await fs.chmod(shellPath, 0o700);
  return {
    shell: shellPath,
    guardDirectory,
    timeoutSec,
    timeoutEnforced: Boolean(timeoutPath),
    grepSkipDevices,
  };
}
