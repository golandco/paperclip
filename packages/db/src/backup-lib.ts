import { constants, createReadStream, createWriteStream, existsSync, unlinkSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { open as openFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import postgres from "postgres";
import { randomUUID } from "node:crypto";

export type BackupRetentionPolicy = {
  dailyDays: number;
  weeklyWeeks: number;
  monthlyMonths: number;
};

export type RunDatabaseBackupOptions = {
  connectionString: string;
  backupDir: string;
  retention: BackupRetentionPolicy;
  filenamePrefix?: string;
  connectTimeoutSeconds?: number;
  /**
   * Keep every backup newer than this many hours. Defaults to
   * PAPERCLIP_DB_BACKUP_HOURLY_RETENTION_HOURS or 24.
   */
  hourlyRetentionHours?: number;
  /**
   * IANA time zone for daily, weekly, and monthly calendar buckets. Defaults to
   * PAPERCLIP_DB_BACKUP_RETENTION_TIMEZONE or UTC.
   */
  retentionTimeZone?: string;
  /**
   * Extra backup basenames pinned as rollback copies. Defaults to the
   * comma-separated PAPERCLIP_DB_BACKUP_PINNED_FILES environment variable.
   */
  pinnedBackupFiles?: string[];
  /**
   * Compute and report the exact prune plan without deleting files. Defaults to
   * PAPERCLIP_DB_BACKUP_PRUNE_DRY_RUN=true.
   */
  pruneDryRun?: boolean;
  /** Receives the exact prune plan before any file is unlinked. */
  onPrunePlan?: (plan: BackupPrunePlan) => void | Promise<void>;
  /**
   * @deprecated Migration-journal schemas are included with the normal backup
   * scope. This option is kept for compatibility and no longer changes backup
   * engine selection.
   */
  includeMigrationJournal?: boolean;
  excludeTables?: string[];
  nullifyColumns?: Record<string, string[]>;
  backupEngine?: "auto" | "pg_dump" | "javascript";
  /** Optional durability gate. A rejected archive must not prune history. */
  verifyBeforePrune?: (backupFile: string) => Promise<void>;
};

export type BackupRetentionTier = "hourly" | "daily" | "weekly" | "monthly" | "pinned";

export type BackupPruneEntry = {
  name: string;
  path: string;
  sizeBytes: number;
  mtime: string;
  mtimeMs: number;
  dev: number;
  inode: number;
  tier: BackupRetentionTier | null;
  reason: string;
};

export type BackupPrunePlan = {
  generatedAt: string;
  backupDir: string;
  filenamePrefix: string;
  retention: BackupRetentionPolicy;
  hourlyRetentionHours: number;
  timeZone: string;
  dryRun: boolean;
  pinnedLatestHealthy: string | null;
  blockedReason: string | null;
  warnings: string[];
  keep: BackupPruneEntry[];
  delete: BackupPruneEntry[];
  keepCount: number;
  keepBytes: number;
  deleteCount: number;
  deleteBytes: number;
};

export type PlanDatabaseBackupPruneOptions = {
  backupDir: string;
  retention: BackupRetentionPolicy;
  filenamePrefix?: string;
  hourlyRetentionHours?: number;
  retentionTimeZone?: string;
  now?: Date;
  pinnedBackupFiles?: string[];
  /**
   * A backup file already verified by the caller (for example the archive just
   * created by runDatabaseBackup). It is pinned as the newest healthy copy
   * without re-reading the archive.
   */
  verifiedBackupFile?: string;
  dryRun?: boolean;
};

export type PruneDatabaseBackupsResult = {
  plan: BackupPrunePlan;
  prunedCount: number;
  prunedBytes: number;
};

export type RunDatabaseBackupResult = {
  backupFile: string;
  sizeBytes: number;
  prunedCount: number;
  /** Exact retention decision computed after archive verification. */
  prunePlan?: BackupPrunePlan;
};

type BackupLockRecord = {
  /** Version 2 records are written only by the stable-inode lock. */
  version: 1 | 2;
  /** Version 2 distinguishes an owned lock from a cleanly released marker. */
  state?: "held" | "idle";
  pid: number;
  hostname: string;
  token: string;
  startedAt: string;
  /** Linux boot id and /proc start ticks used to detect PID reuse. */
  bootId?: string;
  processStartTime?: string;
};

export type BackupLockHandle = {
  lockPath: string;
  release: () => Promise<void>;
};

export class DatabaseBackupLockError extends Error {
  readonly code = "database_backup_locked";
  constructor(message: string, readonly lockPath: string) {
    super(message);
    this.name = "DatabaseBackupLockError";
  }
}

export class BackupArchiveVerificationError extends Error {
  readonly code = "backup_archive_invalid";
  constructor(readonly backupName: string, detail: string) {
    super(`Backup archive ${backupName} failed verification: ${detail}`);
    this.name = "BackupArchiveVerificationError";
  }
}

export class BackupPruneConflictError extends Error {
  readonly code = "backup_prune_conflict";
  constructor(message: string) {
    super(message);
    this.name = "BackupPruneConflictError";
  }
}

export type RunDatabaseRestoreOptions = {
  connectionString: string;
  backupFile: string;
  connectTimeoutSeconds?: number;
};

type SequenceDefinition = {
  is_identity: boolean;
  sequence_schema: string;
  sequence_name: string;
  data_type: string;
  start_value: string;
  minimum_value: string;
  maximum_value: string;
  increment: string;
  cycle_option: "YES" | "NO";
  owner_schema: string | null;
  owner_table: string | null;
  owner_column: string | null;
};

type TableDefinition = {
  schema_name: string;
  tablename: string;
};

type ExtensionDefinition = {
  extension_name: string;
  schema_name: string;
};

const DEFAULT_BACKUP_WRITE_BUFFER_BYTES = 1024 * 1024;
const BACKUP_DATA_CURSOR_ROWS = 100;
const BACKUP_CLI_STDERR_BYTES = 64 * 1024;
const BACKUP_BREAKPOINT_DETECT_BYTES = 64 * 1024;

const STATEMENT_BREAKPOINT = "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900";

function sanitizeRestoreErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const firstLine = typeof record.message === "string"
      ? record.message.split(/\r?\n/, 1)[0]?.trim()
      : "";
    const detail = typeof record.detail === "string" ? record.detail.trim() : "";
    const severity = typeof record.severity === "string" ? record.severity.trim() : "";
    const message = firstLine || detail || (error instanceof Error ? error.message : String(error));
    return severity ? `${severity}: ${message}` : message;
  }
  return error instanceof Error ? error.message : String(error);
}

function timestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.trunc(parsed));
}

function normalizeHourlyRetentionHours(value?: number): number {
  const envValue = process.env.PAPERCLIP_DB_BACKUP_HOURLY_RETENTION_HOURS?.trim();
  const raw = value ?? (envValue ? Number(envValue) : 24);
  return Math.min(24 * 365, normalizePositiveInt(raw, 24));
}

function normalizeRetentionPolicy(retention: BackupRetentionPolicy): BackupRetentionPolicy {
  return {
    dailyDays: normalizePositiveInt(retention?.dailyDays, 7),
    weeklyWeeks: normalizePositiveInt(retention?.weeklyWeeks, 4),
    monthlyMonths: normalizePositiveInt(retention?.monthlyMonths, 1),
  };
}

function resolveRetentionTimeZone(timeZone?: string): string {
  const raw = timeZone ?? process.env.PAPERCLIP_DB_BACKUP_RETENTION_TIMEZONE ?? "UTC";
  const candidate = raw.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    throw new Error(`Invalid backup retention time zone: ${candidate}`);
  }
}

function resolvePinnedBackupNames(values?: string[]): Set<string> {
  const envValues = process.env.PAPERCLIP_DB_BACKUP_PINNED_FILES?.split(",") ?? [];
  // Environment defaults and explicit options are additive: an empty option
  // array (as passed by the CLI when no --pin flag is used) must not discard
  // the documented environment pin list.
  return new Set(
    [...envValues, ...(values ?? [])]
      .map((value) => basename(value.trim()))
      .filter((value) => value.length > 0),
  );
}

type CalendarDate = { year: number; month: number; day: number };

function calendarDateInZone(date: Date, formatter: Intl.DateTimeFormat): CalendarDate {
  let year = 0;
  let month = 0;
  let day = 0;
  for (const part of formatter.formatToParts(date)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  return { year, month, day };
}

function calendarDayKey(parts: CalendarDate): string {
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/**
 * ISO week key for a local calendar date. The date components are already in
 * the retention time zone, so calendar math is performed in UTC to avoid
 * host-timezone dependence.
 */
function isoWeekKey(parts: CalendarDate): string {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function monthKey(parts: CalendarDate): string {
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}`;
}

async function syncRegularFile(filePath: string): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function parseBackupLockRecord(raw: string): BackupLockRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<BackupLockRecord> | null;
    if (
      !parsed
      || (parsed.version !== 1 && parsed.version !== 2)
      || (parsed.version === 2 && parsed.state !== "held" && parsed.state !== "idle")
      || typeof parsed.pid !== "number"
      || typeof parsed.hostname !== "string"
      || typeof parsed.token !== "string"
      || typeof parsed.startedAt !== "string"
      || (parsed.bootId !== undefined && typeof parsed.bootId !== "string")
      || (parsed.processStartTime !== undefined && typeof parsed.processStartTime !== "string")
    ) {
      return null;
    }
    return parsed as BackupLockRecord;
  } catch {
    return null;
  }
}

let cachedLinuxBootId: string | null | undefined;

async function readLinuxBootId(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  if (cachedLinuxBootId !== undefined) return cachedLinuxBootId;
  try {
    cachedLinuxBootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() || null;
  } catch {
    cachedLinuxBootId = null;
  }
  return cachedLinuxBootId;
}

type ProcessStartTimeLookup =
  | { kind: "found"; startTime: string }
  | { kind: "missing" }
  | { kind: "unknown" };

async function readLinuxProcessStartTimeDetailed(pid: number): Promise<ProcessStartTimeLookup> {
  if (process.platform !== "linux") return { kind: "unknown" };
  if (!Number.isInteger(pid) || pid <= 0) return { kind: "unknown" };
  try {
    const raw = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close < 0) return { kind: "unknown" };
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    // /proc/<pid>/stat after "(comm)": fields[0] is state (field 3);
    // starttime is field 22, therefore index 19.
    const startTime = fields[19];
    return startTime ? { kind: "found", startTime } : { kind: "unknown" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return { kind: "missing" };
    return { kind: "unknown" };
  }
}

async function readLinuxProcessStartTime(pid: number): Promise<string | null> {
  const lookup = await readLinuxProcessStartTimeDetailed(pid);
  return lookup.kind === "found" ? lookup.startTime : null;
}

function processExistsBySignal(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ESRCH is the only positive proof that the PID is gone. EPERM or any
    // unexpected error (hidden /proc, namespace change) fails closed.
    return code !== "ESRCH";
  }
}

const BACKUP_LOCK_FILENAME = ".paperclip-backup.lock";
const BACKUP_FLOCK_EXIT_LOCKED = 73;
const BACKUP_TEMP_FILE_PREFIX = ".paperclip-backup-tmp-";
const BACKUP_TEMP_STALE_MS = 24 * 60 * 60 * 1000;

let cachedHasFlockCommand: boolean | undefined;

function hasFlockCommand(): boolean {
  if (process.platform === "win32") return false;
  if (cachedHasFlockCommand !== undefined) return cachedHasFlockCommand;
  try {
    cachedHasFlockCommand = spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    cachedHasFlockCommand = false;
  }
  return cachedHasFlockCommand;
}

function lockOwnerLabel(record: BackupLockRecord | null): string {
  return record
    ? ` (pid ${record.pid} on ${record.hostname}, started ${record.startedAt})`
    : "";
}

async function readBackupLockRecordText(handle: FileHandle): Promise<string> {
  const info = await handle.stat();
  if (!info.isFile() || info.size <= 0) return "";
  const length = Math.min(info.size, 64 * 1024);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, 0);
  return buffer.subarray(0, bytesRead).toString("utf8");
}

async function writeBackupLockRecord(
  handle: FileHandle,
  record: BackupLockRecord | null,
): Promise<void> {
  await handle.truncate(0);
  if (record) {
    const payload = Buffer.from(JSON.stringify(record), "utf8");
    let offset = 0;
    while (offset < payload.length) {
      const { bytesWritten } = await handle.write(
        payload,
        offset,
        payload.length - offset,
        offset,
      );
      if (bytesWritten <= 0) throw new Error("failed to write backup lock diagnostic record");
      offset += bytesWritten;
    }
  }
  await handle.sync();
}

async function isBackupLockOwnerLive(
  record: BackupLockRecord,
  currentBootId: string | null,
): Promise<boolean> {
  // A boot id only proves a reboot on the same hostname. Records from another
  // host/directory mount are unverifiable here, so fail closed.
  if (record.hostname !== hostname()) return true;
  if (record.bootId && currentBootId && record.bootId !== currentBootId) {
    return false;
  }
  if (record.processStartTime) {
    const lookup = await readLinuxProcessStartTimeDetailed(record.pid);
    if (lookup.kind === "found") {
      return lookup.startTime === record.processStartTime;
    }
    // Missing/unreadable /proc is not proof of death: confirm with a signal
    // probe; ESRCH is the only positive evidence that the owner exited.
    return processExistsBySignal(record.pid);
  }
  return processExistsBySignal(record.pid);
}

type FlockAttemptResult =
  | { kind: "acquired" }
  | { kind: "locked" }
  | { kind: "unavailable" };

/**
 * Apply an exclusive `flock` to an already-open lock-file handle by asking the
 * util-linux helper to lock inherited fd 3. The kernel lock is attached to this
 * open file description and remains held through `handle`; when the process
 * exits or closes the handle, the kernel releases it. The lock pathname itself
 * is never unlinked or renamed, so every contender locks the same inode.
 */
async function tryFlockOnHandle(handle: FileHandle): Promise<FlockAttemptResult> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stderr = "";
    const child = spawn(
      "flock",
      ["-n", "-E", String(BACKUP_FLOCK_EXIT_LOCKED), "3"],
      { stdio: ["ignore", "ignore", "pipe", handle.fd] },
    );
    const resolveOnce = (value: FlockAttemptResult) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        resolveOnce({ kind: "unavailable" });
      } else {
        rejectOnce(error);
      }
    });
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolveOnce({ kind: "acquired" });
      } else if (code === BACKUP_FLOCK_EXIT_LOCKED) {
        resolveOnce({ kind: "locked" });
      } else {
        rejectOnce(new Error(
          `flock helper failed (${code === null ? `signal ${String(signal)}` : `exit ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        ));
      }
    });
  });
}

async function cleanupStaleBackupTempFiles(backupDir: string, now: Date): Promise<void> {
  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(BACKUP_TEMP_FILE_PREFIX)) continue;
    if (!name.endsWith(".sql") && !name.endsWith(".sql.gz")) continue;
    const fullPath = resolve(backupDir, name);
    try {
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      if (now.getTime() - info.mtimeMs <= BACKUP_TEMP_STALE_MS) continue;
      await unlink(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Best-effort cleanup must not fail the backup.
      }
    }
  }
}

export type AcquireDatabaseBackupLockOptions = {
  now?: Date;
  /**
   * @internal Deterministic test hook invoked after the stable lock inode is
   * opened and verified, immediately before the kernel `flock` attempt.
   */
  onLockFileOpened?: () => void | Promise<void>;
};

/**
 * Cross-process backup lock inside the backup directory. On Linux the lock is
 * an OS advisory `flock` attached to a stable lock inode that is never
 * unlinked or renamed, including on release and crash recovery. The kernel
 * releases the lock when the owning process closes the handle or exits. The
 * diagnostic JSON record (version 2, held/idle) lives in the same stable inode
 * and is written only while the exclusive kernel lock is held. Pre-existing
 * empty/unparseable legacy records and live legacy v1 owners fail closed;
 * platforms without `flock` fail closed instead of mixing lock modes.
 */
export async function acquireDatabaseBackupLock(
  backupDir: string,
  options: AcquireDatabaseBackupLockOptions = {},
): Promise<BackupLockHandle> {
  const directory = resolve(backupDir);
  await mkdir(directory, { recursive: true });
  const lockPath = resolve(directory, BACKUP_LOCK_FILENAME);
  const token = randomUUID();
  const bootId = await readLinuxBootId();
  const processStartTime = await readLinuxProcessStartTime(process.pid);
  const record: BackupLockRecord = {
    version: 2,
    state: "held",
    pid: process.pid,
    hostname: hostname(),
    token,
    startedAt: (options.now ?? new Date()).toISOString(),
    ...(bootId ? { bootId } : {}),
    ...(processStartTime ? { processStartTime } : {}),
  };

  if (!hasFlockCommand()) {
    throw new Error(
      "Database backup lock requires the util-linux `flock` helper; refusing backup/prune without a stable process-owned lock",
    );
  }

  let handle: FileHandle;
  let created = false;
  try {
    // O_EXCL distinguishes a brand-new stable lock inode (which we are about
    // to initialize) from a pre-existing empty legacy O_EXCL lock file, which
    // must fail closed rather than be overwritten.
    for (let attempt = 0; ; attempt += 1) {
      try {
        handle = await open(
          lockPath,
          constants.O_RDWR
            | constants.O_CREAT
            | constants.O_EXCL
            | constants.O_NOFOLLOW
            | constants.O_NONBLOCK,
          0o600,
        );
        created = true;
        break;
      } catch (createError) {
        const createCode = (createError as NodeJS.ErrnoException).code;
        if (createCode !== "EEXIST") throw createError;
        try {
          handle = await open(
            lockPath,
            constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          created = false;
          break;
        } catch (openError) {
          if ((openError as NodeJS.ErrnoException).code === "ENOENT" && attempt < 2) {
            continue;
          }
          throw openError;
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error("Database backup lock path is a symbolic link; refusing to lock");
    }
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error("Database backup lock path is not a regular file");
    }
    const pathInfoBefore = await lstat(lockPath);
    if (
      !pathInfoBefore.isFile()
      || pathInfoBefore.dev !== info.dev
      || pathInfoBefore.ino !== info.ino
    ) {
      throw new Error("Database backup lock pathname changed while opening stable lock inode");
    }

    if (options.onLockFileOpened) await options.onLockFileOpened();
    const flock = await tryFlockOnHandle(handle);
    if (flock.kind === "unavailable") {
      throw new Error(
        "OS flock helper became unavailable after preflight check; refusing backup/prune without a stable process-owned lock",
      );
    }
    if (flock.kind === "locked") {
      const rawOwner = await readBackupLockRecordText(handle).catch(() => "");
      const owner = rawOwner.trim() ? parseBackupLockRecord(rawOwner) : null;
      throw new DatabaseBackupLockError(
        `Database backup lock is already held${lockOwnerLabel(owner)}`,
        lockPath,
      );
    }

    let pathInfoAfter;
    try {
      pathInfoAfter = await lstat(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          "Database backup lock pathname disappeared while acquiring stable lock inode",
        );
      }
      throw error;
    }
    if (
      !pathInfoAfter.isFile()
      || pathInfoAfter.dev !== info.dev
      || pathInfoAfter.ino !== info.ino
    ) {
      throw new Error(
        "Database backup lock pathname was replaced while acquiring stable lock inode",
      );
    }

    if (!created) {
      const rawExisting = await readBackupLockRecordText(handle);
      if (!rawExisting.trim()) {
        throw new Error(
          "Database backup lock file is empty; refusing to overwrite a possible just-created legacy O_EXCL lock",
        );
      }
      const existing = parseBackupLockRecord(rawExisting);
      if (!existing) {
        throw new Error(
          "Database backup lock record is unparseable/partial; refusing to mix lock modes",
        );
      }
      // Version 2 records belong to this stable-flock scheme. Reaching this
      // point proves the kernel flock was free, so any v2 record (including a
      // held marker left by a failed release clear) is stale and safe to
      // replace. Only legacy version 1 records need a liveness check because
      // the old O_EXCL mode did not participate in flock.
      if (existing.version === 1 && await isBackupLockOwnerLive(existing, bootId)) {
        throw new DatabaseBackupLockError(
          `Database backup lock pathname has a live legacy owner${lockOwnerLabel(existing)}; refusing mixed lock modes`,
          lockPath,
        );
      }
    }

    await writeBackupLockRecord(handle, record);
    await syncDirectory(directory).catch(() => {});
    let released = false;
    return {
      lockPath,
      release: async () => {
        if (released) return;
        released = true;
        try {
          // Replace the diagnostic record with an explicit idle marker under
          // the still-held kernel lock; the stable inode/pathname stay intact.
          await writeBackupLockRecord(handle, { ...record, state: "idle" });
        } catch {
          // Best-effort idle marker: closing the handle still releases the
          // kernel lock and a leftover v2 held marker is safe to replace on
          // the next acquisition because kernel flock already proved it stale.
        }
        await handle.close().catch(() => {});
      },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * Verify that an archive is a readable gzip stream (or a non-empty plain SQL
 * file) containing at least one non-whitespace byte. This reads the complete
 * archive so the gzip trailer/CRC is checked before publishing or pinning it.
 */
export async function verifyDatabaseBackupArchive(
  filePath: string,
  displayName = basename(filePath),
): Promise<{ sizeBytes: number; uncompressedBytes: number }> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size === 0) throw new Error("file is empty");
  } catch (error) {
    throw new BackupArchiveVerificationError(
      displayName,
      error instanceof Error ? error.message : String(error),
    );
  }

  let rawStream: ReturnType<typeof handle.createReadStream> | null = null;
  let gunzipStream: ReturnType<typeof createGunzip> | null = null;
  let uncompressedBytes = 0;
  let hasSqlContent = false;
  try {
    rawStream = handle.createReadStream({ autoClose: false });
    let stream: AsyncIterable<Buffer | string> = rawStream;
    if (filePath.endsWith(".gz")) {
      gunzipStream = createGunzip();
      stream = rawStream.pipe(gunzipStream);
    }
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      uncompressedBytes += buffer.length;
      if (!hasSqlContent) {
        for (const byte of buffer) {
          if (byte > 32) {
            hasSqlContent = true;
            break;
          }
        }
      }
    }
    if (!hasSqlContent) throw new Error("archive contains no SQL");
    const sizeBytes = (await handle.stat()).size;
    return { sizeBytes, uncompressedBytes };
  } catch (error) {
    if (error instanceof BackupArchiveVerificationError) throw error;
    throw new BackupArchiveVerificationError(
      displayName,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    gunzipStream?.destroy();
    rawStream?.destroy();
    await handle.close().catch(() => {});
  }
}

type PlanEntryInternal = {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  dev: number;
  inode: number;
  keep: boolean;
  tier: BackupRetentionTier | null;
  reason: string;
};

function toPublicPlanEntry(entry: PlanEntryInternal): BackupPruneEntry {
  return {
    name: entry.name,
    path: entry.path,
    sizeBytes: entry.sizeBytes,
    mtime: new Date(entry.mtimeMs).toISOString(),
    mtimeMs: entry.mtimeMs,
    dev: entry.dev,
    inode: entry.inode,
    tier: entry.tier,
    reason: entry.reason,
  };
}

function buildBackupPrunePlan(input: {
  backupDir: string;
  filenamePrefix: string;
  retention: BackupRetentionPolicy;
  hourlyRetentionHours: number;
  timeZone: string;
  dryRun: boolean;
  pinnedLatestHealthy: string | null;
  blockedReason: string | null;
  warnings: string[];
  entries: PlanEntryInternal[];
  now: Date;
}): BackupPrunePlan {
  const keep: BackupPruneEntry[] = [];
  const remove: BackupPruneEntry[] = [];
  for (const entry of input.entries) {
    const publicEntry = toPublicPlanEntry(entry);
    if (entry.keep) keep.push(publicEntry);
    else remove.push(publicEntry);
  }
  return {
    generatedAt: input.now.toISOString(),
    backupDir: input.backupDir,
    filenamePrefix: input.filenamePrefix,
    retention: input.retention,
    hourlyRetentionHours: input.hourlyRetentionHours,
    timeZone: input.timeZone,
    dryRun: input.dryRun,
    pinnedLatestHealthy: input.pinnedLatestHealthy,
    blockedReason: input.blockedReason,
    warnings: input.warnings,
    keep,
    delete: remove,
    keepCount: keep.length,
    keepBytes: keep.reduce((total, entry) => total + entry.sizeBytes, 0),
    deleteCount: remove.length,
    deleteBytes: remove.reduce((total, entry) => total + entry.sizeBytes, 0),
  };
}

/**
 * Multi-tier database backup retention:
 * - Hourly: keep every backup newer than `hourlyRetentionHours` (default 24).
 * - Daily: keep one backup per local calendar day older than the hourly
 *   window, for `dailyDays` available days (sparse days do not empty the tier).
 * - Weekly: keep one backup per ISO week older than the oldest daily point,
 *   for `weeklyWeeks` available weeks.
 * - Monthly: keep one backup per calendar month older than the oldest weekly
 *   point, for `monthlyMonths` available months.
 * - Everything else is a deletion candidate.
 *
 * The newest healthy archive is always pinned. A newer archive that fails
 * gzip/SQL verification blocks all deletions so a broken backup cannot cause
 * older recovery points to be pruned. Calendar buckets use an IANA time zone
 * (UTC by default) and are based on file mtime, not the filename text.
 */
export async function planDatabaseBackupPrune(
  options: PlanDatabaseBackupPruneOptions,
): Promise<BackupPrunePlan> {
  const backupDir = resolve(options.backupDir);
  const filenamePrefix = options.filenamePrefix ?? "paperclip";
  const retention = normalizeRetentionPolicy(options.retention);
  const hourlyRetentionHours = normalizeHourlyRetentionHours(options.hourlyRetentionHours);
  const timeZone = resolveRetentionTimeZone(options.retentionTimeZone);
  const now = options.now ?? new Date(Date.now());
  const nowMs = now.getTime();
  const dryRun = options.dryRun === true;
  const warnings: string[] = [];
  const pinnedNames = resolvePinnedBackupNames(options.pinnedBackupFiles);

  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return buildBackupPrunePlan({
        backupDir,
        filenamePrefix,
        retention,
        hourlyRetentionHours,
        timeZone,
        dryRun,
        pinnedLatestHealthy: null,
        blockedReason: null,
        warnings,
        entries: [],
        now,
      });
    }
    throw error;
  }

  const entries: PlanEntryInternal[] = [];
  for (const name of names) {
    if (!name.startsWith(`${filenamePrefix}-`)) continue;
    if (!name.endsWith(".sql") && !name.endsWith(".sql.gz")) continue;
    const fullPath = resolve(backupDir, name);
    let info;
    try {
      info = await lstat(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      warnings.push(`skipped_unsafe_entry:${name}`);
      continue;
    }
    entries.push({
      name,
      path: fullPath,
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
      dev: info.dev,
      inode: info.ino,
      keep: false,
      tier: null,
      reason: "beyond_retention",
    });
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  let pinnedLatest: PlanEntryInternal | null = null;
  let blockedReason: string | null = null;
  for (const pinnedName of pinnedNames) {
    if (!entries.some((entry) => entry.name === pinnedName)) {
      warnings.push(`pinned_backup_not_found:${pinnedName}`);
      blockedReason ??= "pinned_backup_not_found";
    }
  }
  const verifiedPath = options.verifiedBackupFile ? resolve(options.verifiedBackupFile) : null;
  const verifiedIndex = verifiedPath
    ? entries.findIndex((entry) => entry.path === verifiedPath)
    : -1;
  if (verifiedPath && verifiedIndex < 0) {
    warnings.push(`verified_backup_not_in_directory:${basename(verifiedPath)}`);
  }
  if (verifiedIndex === 0) {
    pinnedLatest = entries[0]!;
  } else if (verifiedIndex > 0) {
    // The caller-verified file is not the newest entry (clock skew, a newer
    // external file, or a corrupt newer archive). Verify newer entries first;
    // a newer healthy copy becomes the pin, while a newer failure must block
    // pruning even though verifiedBackupFile itself is healthy.
    let sawUnhealthyNewer = false;
    for (let index = 0; index < verifiedIndex; index += 1) {
      const entry = entries[index]!;
      try {
        await verifyDatabaseBackupArchive(entry.path);
        pinnedLatest = entry;
        break;
      } catch (error) {
        sawUnhealthyNewer = true;
        warnings.push(
          `archive_invalid:${entry.name}:${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (sawUnhealthyNewer) {
      // Any newer archive that failed verification blocks pruning, even if
      // an intermediate newer archive is healthy.
      pinnedLatest ??= entries[verifiedIndex]!;
      blockedReason = "newest_backup_failed_verification";
    } else if (!pinnedLatest) {
      pinnedLatest = entries[verifiedIndex]!;
    }
  }

  if (!pinnedLatest && entries.length > 0) {
    let sawUnhealthyNewer = false;
    for (const entry of entries) {
      try {
        await verifyDatabaseBackupArchive(entry.path);
        pinnedLatest = entry;
        break;
      } catch (error) {
        sawUnhealthyNewer = true;
        warnings.push(
          `archive_invalid:${entry.name}:${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (sawUnhealthyNewer) {
      blockedReason = pinnedLatest
        ? "newest_backup_failed_verification"
        : "no_healthy_backup";
    }
  }

  // Explicit rollback pins must themselves verify before older recovery
  // points can be pruned. The newest healthy archive was already verified
  // above (or by the caller for verifiedBackupFile).
  for (const entry of entries) {
    if (!pinnedNames.has(entry.name) || pinnedLatest?.name === entry.name) continue;
    try {
      await verifyDatabaseBackupArchive(entry.path);
    } catch (error) {
      blockedReason ??= "pinned_backup_failed_verification";
      warnings.push(
        `pinned_archive_invalid:${entry.name}:${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const markRollbackPins = () => {
    for (const entry of entries) {
      if (pinnedNames.has(entry.name)) {
        entry.keep = true;
        entry.tier = "pinned";
        entry.reason = "pinned_rollback";
      }
    }
    if (pinnedLatest) {
      pinnedLatest.keep = true;
      pinnedLatest.tier = "pinned";
      pinnedLatest.reason = "pinned_latest_healthy";
    }
  };

  if (blockedReason) {
    for (const entry of entries) {
      entry.keep = true;
      entry.tier = null;
      entry.reason = `blocked:${blockedReason}`;
    }
    markRollbackPins();
    return buildBackupPrunePlan({
      backupDir,
      filenamePrefix,
      retention,
      hourlyRetentionHours,
      timeZone,
      dryRun,
      pinnedLatestHealthy: pinnedLatest?.name ?? null,
      blockedReason,
      warnings,
      entries,
      now,
    });
  }

  if (entries.length === 0) {
    return buildBackupPrunePlan({
      backupDir,
      filenamePrefix,
      retention,
      hourlyRetentionHours,
      timeZone,
      dryRun,
      pinnedLatestHealthy: null,
      blockedReason: null,
      warnings,
      entries,
      now,
    });
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hourlyCutoffMs = nowMs - hourlyRetentionHours * 60 * 60 * 1000;
  const older: PlanEntryInternal[] = [];
  for (const entry of entries) {
    if (entry.mtimeMs >= hourlyCutoffMs) {
      entry.keep = true;
      entry.tier = "hourly";
      entry.reason = `last_${hourlyRetentionHours}h_hourly`;
    } else {
      older.push(entry);
    }
  }

  const buckets = new Map<PlanEntryInternal, { day: string; week: string; month: string }>();
  for (const entry of older) {
    const calendar = calendarDateInZone(new Date(entry.mtimeMs), formatter);
    buckets.set(entry, {
      day: calendarDayKey(calendar),
      week: isoWeekKey(calendar),
      month: monthKey(calendar),
    });
  }

  // Daily tier: one newest backup per available local day older than the
  // hourly window. Sparse days simply continue to the previous available day.
  const dailySeen = new Set<string>();
  let lastDailyIndex = -1;
  for (let index = 0; index < older.length && dailySeen.size < retention.dailyDays; index += 1) {
    const entry = older[index]!;
    const bucket = buckets.get(entry)!;
    if (dailySeen.has(bucket.day)) continue;
    dailySeen.add(bucket.day);
    entry.keep = true;
    entry.tier = "daily";
    entry.reason = `daily_point:${bucket.day}`;
    lastDailyIndex = index;
  }

  // Weekly tier: one newest backup per available ISO week older than the
  // oldest retained daily point.
  const weeklySeen = new Set<string>();
  let lastWeeklyIndex = lastDailyIndex;
  if (lastDailyIndex >= 0) {
    weeklySeen.add(buckets.get(older[lastDailyIndex]!)!.week);
    let weeklyAdded = 0;
    for (let index = lastDailyIndex + 1; index < older.length && weeklyAdded < retention.weeklyWeeks; index += 1) {
      const entry = older[index]!;
      const bucket = buckets.get(entry)!;
      if (weeklySeen.has(bucket.week)) continue;
      weeklySeen.add(bucket.week);
      entry.keep = true;
      entry.tier = "weekly";
      entry.reason = `weekly_point:${bucket.week}`;
      weeklyAdded += 1;
      lastWeeklyIndex = index;
    }
  }

  // Monthly tier: one newest backup per available calendar month older than
  // the oldest retained weekly point.
  if (lastWeeklyIndex >= 0) {
    const monthlySeen = new Set<string>();
    monthlySeen.add(buckets.get(older[lastWeeklyIndex]!)!.month);
    let monthlyAdded = 0;
    for (let index = lastWeeklyIndex + 1; index < older.length && monthlyAdded < retention.monthlyMonths; index += 1) {
      const entry = older[index]!;
      const bucket = buckets.get(entry)!;
      if (monthlySeen.has(bucket.month)) continue;
      monthlySeen.add(bucket.month);
      entry.keep = true;
      entry.tier = "monthly";
      entry.reason = `monthly_point:${bucket.month}`;
      monthlyAdded += 1;
    }
  }

  markRollbackPins();

  return buildBackupPrunePlan({
    backupDir,
    filenamePrefix,
    retention,
    hourlyRetentionHours,
    timeZone,
    dryRun,
    pinnedLatestHealthy: pinnedLatest?.name ?? null,
    blockedReason,
    warnings,
    entries,
    now,
  });
}

async function applyPlannedBackupDeletions(
  plan: BackupPrunePlan,
): Promise<{ prunedCount: number; prunedBytes: number }> {
  if (plan.delete.length === 0) return { prunedCount: 0, prunedBytes: 0 };

  const assertCandidateUnchanged = async (entry: BackupPruneEntry) => {
    let current;
    try {
      current = await lstat(entry.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new BackupPruneConflictError(
          `Backup prune candidate disappeared before deletion: ${entry.name}`,
        );
      }
      throw error;
    }
    if (
      current.isSymbolicLink()
      || !current.isFile()
      || current.dev !== entry.dev
      || current.ino !== entry.inode
      || current.size !== entry.sizeBytes
      || current.mtimeMs !== entry.mtimeMs
    ) {
      throw new BackupPruneConflictError(
        `Backup prune candidate changed before deletion: ${entry.name}`,
      );
    }
  };

  // Revalidate every path before deleting anything. If the directory changed
  // after planning (or a file was replaced), abort with zero deletions.
  for (const entry of plan.delete) {
    await assertCandidateUnchanged(entry);
  }

  let prunedCount = 0;
  let prunedBytes = 0;
  for (const entry of plan.delete) {
    // Revalidate each candidate again immediately before its unlink; the
    // process lock does not protect against a non-cooperating writer.
    await assertCandidateUnchanged(entry);
    try {
      await unlink(entry.path);
      prunedCount += 1;
      prunedBytes += entry.sizeBytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return { prunedCount, prunedBytes };
}

async function executeBackupPrunePlan(
  options: PlanDatabaseBackupPruneOptions,
  onPlan?: (plan: BackupPrunePlan) => void | Promise<void>,
): Promise<PruneDatabaseBackupsResult> {
  if (!options.dryRun) {
    await cleanupStaleBackupTempFiles(resolve(options.backupDir), options.now ?? new Date());
  }
  const plan = await planDatabaseBackupPrune(options);
  await onPlan?.(plan);
  if (options.dryRun || plan.blockedReason) {
    return { plan, prunedCount: 0, prunedBytes: 0 };
  }
  const applied = await applyPlannedBackupDeletions(plan);
  return { plan, ...applied };
}

/**
 * Compute and optionally apply a multi-tier backup retention plan. A dry run
 * never takes the lock or modifies the backup directory. A real run holds the
 * cross-process backup lock through planning, revalidation and unlinking.
 */
export async function pruneDatabaseBackups(
  options: PlanDatabaseBackupPruneOptions,
): Promise<PruneDatabaseBackupsResult> {
  if (options.dryRun) {
    return executeBackupPrunePlan({ ...options, dryRun: true });
  }
  const lock = await acquireDatabaseBackupLock(options.backupDir);
  try {
    return await executeBackupPrunePlan({ ...options, dryRun: false });
  } finally {
    await lock.release();
  }
}

function allocateBackupPaths(
  backupDir: string,
  filenamePrefix: string,
  checkpointSuffix: string,
): { sqlFile: string; backupFile: string; tempSqlFile: string; tempBackupFile: string } {
  const token = `${process.pid}-${randomUUID()}`;
  const tempSqlFile = resolve(backupDir, `.paperclip-backup-tmp-${token}.sql`);
  const tempBackupFile = resolve(backupDir, `.paperclip-backup-tmp-${token}.sql.gz`);
  let base = `${filenamePrefix}-${timestamp()}${checkpointSuffix}`;
  let sqlFile = resolve(backupDir, `${base}.sql`);
  let backupFile = `${sqlFile}.gz`;
  if (existsSync(backupFile) || existsSync(sqlFile)) {
    base = `${base}-${randomUUID()}`;
    sqlFile = resolve(backupDir, `${base}.sql`);
    backupFile = `${sqlFile}.gz`;
  }
  return { sqlFile, backupFile, tempSqlFile, tempBackupFile };
}

async function publishVerifiedBackup(tempBackupFile: string, backupFile: string): Promise<number> {
  await syncRegularFile(tempBackupFile);
  await verifyDatabaseBackupArchive(tempBackupFile, basename(backupFile));
  const sizeBytes = (await stat(tempBackupFile)).size;
  await rename(tempBackupFile, backupFile);
  await syncDirectory(dirname(backupFile));
  return sizeBytes;
}

function formatBackupSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes}B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)}K`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)}M`;
}

function formatSqlLiteral(value: string): string {
  const sanitized = value.replace(/\u0000/g, "");
  let tag = "$paperclip$";
  while (sanitized.includes(tag)) {
    tag = `$paperclip_${Math.random().toString(36).slice(2, 8)}$`;
  }
  return `${tag}${sanitized}${tag}`;
}

function normalizeTableNameSet(values: string[] | undefined): Set<string> {
  return new Set(
    (values ?? [])
      .map(normalizeTableSelector)
      .filter((value) => value.length > 0),
  );
}

function normalizeTableSelector(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return trimmed.includes(".") ? trimmed : tableKey("public", trimmed);
}

function normalizeNullifyColumnMap(values: Record<string, string[]> | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!values) return out;
  for (const [tableName, columns] of Object.entries(values)) {
    const normalizedTable = normalizeTableSelector(tableName);
    if (normalizedTable.length === 0) continue;
    const normalizedColumns = new Set(
      columns
        .map((column) => column.trim())
        .filter((column) => column.length > 0),
    );
    if (normalizedColumns.size > 0) {
      out.set(normalizedTable, normalizedColumns);
    }
  }
  return out;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll("\"", "\"\"")}"`;
}

function quoteQualifiedName(schemaName: string, objectName: string): string {
  return `${quoteIdentifier(schemaName)}.${quoteIdentifier(objectName)}`;
}

function tableKey(schemaName: string, tableName: string): string {
  return `${schemaName}.${tableName}`;
}

function nonSystemSchemaPredicate(identifier: string): string {
  // PostgreSQL reserves pg_ prefixes for system schemas, including temp/toast variants.
  return `${identifier} <> 'information_schema'
    AND ${identifier} NOT LIKE 'pg\\_%' ESCAPE '\\'`;
}

function hasBackupTransforms(opts: RunDatabaseBackupOptions): boolean {
  return (opts.excludeTables?.length ?? 0) > 0 ||
    Object.keys(opts.nullifyColumns ?? {}).length > 0;
}

function formatPostgresArrayElement(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (Array.isArray(value)) return formatPostgresArrayLiteral(value);
  const raw = value instanceof Date
    ? value.toISOString()
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  if (raw.length === 0 || /^null$/i.test(raw) || /[{}\s,"\\]/.test(raw)) {
    return `"${raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }
  return raw;
}

function formatPostgresArrayLiteral(value: unknown[]): string {
  return `{${value.map(formatPostgresArrayElement).join(",")}}`;
}

function formatSqlValue(
  rawValue: unknown,
  columnName: string | undefined,
  nullifiedColumns: Set<string>,
  dataType?: string,
): string {
  const val = columnName && nullifiedColumns.has(columnName) ? null : rawValue;
  if (val === null || val === undefined) return "NULL";
  if (dataType === "json" || dataType === "jsonb") {
    return formatSqlLiteral(JSON.stringify(val));
  }
  if (dataType === "bytea" && val instanceof Uint8Array) {
    return `decode('${Buffer.from(val).toString("hex")}', 'hex')`;
  }
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (val instanceof Date) return formatSqlLiteral(val.toISOString());
  if (Array.isArray(val)) return formatSqlLiteral(formatPostgresArrayLiteral(val));
  if (typeof val === "object") return formatSqlLiteral(JSON.stringify(val));
  return formatSqlLiteral(String(val));
}

function appendCapturedStderr(previous: string, chunk: Buffer | string): string {
  const next = previous + (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk);
  if (Buffer.byteLength(next, "utf8") <= BACKUP_CLI_STDERR_BYTES) return next;
  return Buffer.from(next, "utf8").subarray(-BACKUP_CLI_STDERR_BYTES).toString("utf8");
}

async function waitForChildExit(child: ReturnType<typeof spawn>, label: string): Promise<void> {
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = appendCapturedStderr(stderr, chunk);
  });

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  if (result.signal) {
    throw new Error(`${label} exited via ${result.signal}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
  }
  if (result.code !== 0) {
    throw new Error(`${label} failed with exit code ${result.code ?? "unknown"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
  }
}

async function runPgDumpBackup(opts: {
  connectionString: string;
  backupFile: string;
  connectTimeout: number;
}): Promise<void> {
  const pgDumpBin = process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump";
  const child = spawn(
    pgDumpBin,
    [
      `--dbname=${opts.connectionString}`,
      "--format=plain",
      "--clean",
      "--if-exists",
      "--no-owner",
      "--no-privileges",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: String(opts.connectTimeout),
      },
    },
  );

  if (!child.stdout) {
    throw new Error("pg_dump did not expose stdout");
  }

  await Promise.all([
    pipeline(child.stdout, createGzip(), createWriteStream(opts.backupFile)),
    waitForChildExit(child, pgDumpBin),
  ]);
}

async function restoreWithPsql(opts: RunDatabaseRestoreOptions, connectTimeout: number): Promise<void> {
  const psqlBin = process.env.PAPERCLIP_PSQL_PATH || "psql";
  const child = spawn(
    psqlBin,
    [
      `--dbname=${opts.connectionString}`,
      "--set=ON_ERROR_STOP=1",
      "--quiet",
      "--no-psqlrc",
    ],
    {
      stdio: ["pipe", "ignore", "pipe"],
      env: {
        ...process.env,
        PGCONNECT_TIMEOUT: String(connectTimeout),
      },
    },
  );

  if (!child.stdin) {
    throw new Error("psql did not expose stdin");
  }

  const input = opts.backupFile.endsWith(".gz")
    ? createReadStream(opts.backupFile).pipe(createGunzip())
    : createReadStream(opts.backupFile);

  await Promise.all([
    pipeline(input, child.stdin),
    waitForChildExit(child, psqlBin),
  ]);
}

async function hasStatementBreakpoints(backupFile: string): Promise<boolean> {
  const raw = createReadStream(backupFile);
  const stream = backupFile.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  let text = "";

  try {
    for await (const chunk of stream) {
      text += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (text.includes(STATEMENT_BREAKPOINT)) return true;
      if (Buffer.byteLength(text, "utf8") >= BACKUP_BREAKPOINT_DETECT_BYTES) return false;
    }
    return text.includes(STATEMENT_BREAKPOINT);
  } finally {
    stream.destroy();
    raw.destroy();
  }
}

async function* readRestoreStatements(backupFile: string): AsyncGenerator<string> {
  const raw = createReadStream(backupFile);
  const stream = backupFile.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  stream.setEncoding("utf8");
  const reader = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });
  let statementLines: string[] = [];

  const flushStatement = () => {
    const statement = statementLines.join("\n").trim();
    statementLines = [];
    return statement;
  };

  try {
    for await (const line of reader) {
      if (line === STATEMENT_BREAKPOINT) {
        const statement = flushStatement();
        if (statement.length > 0) {
          yield statement;
        }
        continue;
      }
      statementLines.push(line);
    }

    const trailingStatement = flushStatement();
    if (trailingStatement.length > 0) {
      yield trailingStatement;
    }
  } finally {
    reader.close();
    stream.destroy();
    raw.destroy();
  }
}

export function createBufferedTextFileWriter(filePath: string, maxBufferedBytes = DEFAULT_BACKUP_WRITE_BUFFER_BYTES) {
  const filePromise = openFile(filePath, "w");
  const flushThreshold = Math.max(1, Math.trunc(maxBufferedBytes));
  let bufferedLines: string[] = [];
  let bufferedBytes = 0;
  let firstChunk = true;
  let closed = false;
  let pendingWrite = Promise.resolve();

  const writeChunk = async (chunk: string | Buffer): Promise<void> => {
    const file = await filePromise;
    if (typeof chunk === "string") {
      await file.write(chunk, null, "utf8");
    } else {
      await file.write(chunk);
    }
  };

  const flushBufferedLines = () => {
    if (bufferedLines.length === 0) return;
    const linesToWrite = bufferedLines;
    bufferedLines = [];
    bufferedBytes = 0;
    const chunkBody = linesToWrite.join("\n");
    const chunk = firstChunk ? chunkBody : `\n${chunkBody}`;
    firstChunk = false;
    pendingWrite = pendingWrite.then(() => writeChunk(chunk));
  };

  return {
    emit(line: string) {
      if (closed) {
        throw new Error(`Cannot write to closed backup file: ${filePath}`);
      }
      bufferedLines.push(line);
      bufferedBytes += Buffer.byteLength(line, "utf8") + 1;
      if (bufferedBytes >= flushThreshold) {
        flushBufferedLines();
      }
    },
    async drain() {
      if (closed) {
        throw new Error(`Cannot drain closed backup file: ${filePath}`);
      }
      flushBufferedLines();
      await pendingWrite;
    },
    async writeRaw(chunk: string | Buffer) {
      if (closed) {
        throw new Error(`Cannot write to closed backup file: ${filePath}`);
      }
      flushBufferedLines();
      firstChunk = false;
      pendingWrite = pendingWrite.then(() => writeChunk(chunk));
      await pendingWrite;
    },
    async close() {
      if (closed) return;
      closed = true;
      flushBufferedLines();
      await pendingWrite;
      const file = await filePromise;
      await file.close();
    },
    async abort() {
      if (closed) return;
      closed = true;
      bufferedLines = [];
      bufferedBytes = 0;
      await pendingWrite.catch(() => {});
      await filePromise.then((file) => file.close()).catch(() => {});
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch {
          // Preserve the original backup failure if temporary file cleanup also fails.
        }
      }
    },
  };
}

export async function runDatabaseBackup(opts: RunDatabaseBackupOptions): Promise<RunDatabaseBackupResult> {
  const lock = await acquireDatabaseBackupLock(opts.backupDir);
  try {
    return await runDatabaseBackupLocked(opts);
  } finally {
    await lock.release();
  }
}

async function runDatabaseBackupLocked(opts: RunDatabaseBackupOptions): Promise<RunDatabaseBackupResult> {
  const filenamePrefix = opts.filenamePrefix ?? "paperclip";
  const retention = opts.retention;
  const connectTimeout = Math.max(1, Math.trunc(opts.connectTimeoutSeconds ?? 5));
  const backupEngine = opts.backupEngine ?? "auto";
  let effectiveBackupEngine = backupEngine;
  const canUsePgDump = !hasBackupTransforms(opts);
  const excludedTableNames = normalizeTableNameSet(opts.excludeTables);
  const nullifiedColumnsByTable = normalizeNullifyColumnMap(opts.nullifyColumns);
  let sql = postgres(opts.connectionString, { max: 1, connect_timeout: connectTimeout });
  let sqlClosed = false;
  const closeSql = async () => {
    if (sqlClosed) return;
    sqlClosed = true;
    await sql.end();
  };
  // Initial and final sleep checks can run within the same second. A failed
  // second checkpoint must never overwrite the first verified recovery point.
  const checkpointSuffix = opts.verifyBeforePrune ? `-${randomUUID()}` : "";
  const {
    backupFile,
    tempSqlFile,
    tempBackupFile,
  } = allocateBackupPaths(opts.backupDir, filenamePrefix, checkpointSuffix);
  const writer = createBufferedTextFileWriter(tempSqlFile);
  let committed = false;
  const finalizeBackup = async (): Promise<RunDatabaseBackupResult> => {
    const sizeBytes = await publishVerifiedBackup(tempBackupFile, backupFile);
    await opts.verifyBeforePrune?.(backupFile);
    committed = true;
    const pruneDryRun = opts.pruneDryRun
      ?? process.env.PAPERCLIP_DB_BACKUP_PRUNE_DRY_RUN === "true";
    const prune = await executeBackupPrunePlan({
      backupDir: opts.backupDir,
      filenamePrefix,
      retention,
      hourlyRetentionHours: opts.hourlyRetentionHours,
      retentionTimeZone: opts.retentionTimeZone,
      pinnedBackupFiles: opts.pinnedBackupFiles,
      verifiedBackupFile: backupFile,
      dryRun: pruneDryRun,
    }, opts.onPrunePlan);
    return {
      backupFile,
      sizeBytes,
      prunedCount: prune.prunedCount,
      prunePlan: prune.plan,
    };
  };

  try {
    if (backupEngine === "pg_dump" || (backupEngine === "auto" && canUsePgDump)) {
      await sql`SELECT 1`;
      let dumped = false;
      try {
        await closeSql();
        await runPgDumpBackup({
          connectionString: opts.connectionString,
          backupFile: tempBackupFile,
          connectTimeout,
        });
        dumped = true;
      } catch (error) {
        await rm(tempBackupFile, { force: true }).catch(() => {});
        if (backupEngine === "pg_dump") {
          throw error;
        }
        effectiveBackupEngine = "javascript";
        sql = postgres(opts.connectionString, { max: 1, connect_timeout: connectTimeout });
        sqlClosed = false;
      }
      if (dumped) {
        // Only an engine failure can select the JavaScript fallback. Once
        // pg_dump succeeds, archive verification or persistence failures
        // must retain their original error and must not reuse a closed writer.
        await writer.abort();
        return await finalizeBackup();
      }
    }

    await sql`SELECT 1`;

    const emit = (line: string) => writer.emit(line);
    const emitStatement = (statement: string) => {
      emit(statement);
      emit(STATEMENT_BREAKPOINT);
    };
    const emitStatementBoundary = () => {
      emit(STATEMENT_BREAKPOINT);
    };

    emit("-- Paperclip database backup");
    emit(`-- Created: ${new Date().toISOString()}`);
    emit("");
    emitStatement("BEGIN;");
    emitStatement("SET LOCAL session_replication_role = replica;");
    emitStatement("SET LOCAL client_min_messages = warning;");
    emitStatement("SET LOCAL check_function_bodies = false;");
    emit("");

    const allTables = await sql<TableDefinition[]>`
      SELECT table_schema AS schema_name, table_name AS tablename
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND ${sql.unsafe(nonSystemSchemaPredicate("table_schema"))}
      ORDER BY table_schema, table_name
    `;
    const tables = allTables;
    const includedTableNames = new Set(tables.map(({ schema_name, tablename }) => tableKey(schema_name, tablename)));
    const includedSchemas = new Set(tables.map(({ schema_name }) => schema_name));

    // Get all enums
    const enums = await sql<{ schema_name: string; typname: string; labels: string[] }[]>`
      SELECT n.nspname AS schema_name, t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_enum e ON t.oid = e.enumtypid
      JOIN pg_namespace n ON t.typnamespace = n.oid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      GROUP BY n.nspname, t.typname
      ORDER BY n.nspname, t.typname
    `;
    for (const e of enums) includedSchemas.add(e.schema_name);

    const allSequences = await sql<SequenceDefinition[]>`
      SELECT
        false AS is_identity,
        s.sequence_schema,
        s.sequence_name,
        s.data_type,
        s.start_value,
        s.minimum_value,
        s.maximum_value,
        s.increment,
        s.cycle_option,
        tblns.nspname AS owner_schema,
        tbl.relname AS owner_table,
        attr.attname AS owner_column
      FROM information_schema.sequences s
      JOIN pg_class seq ON seq.relname = s.sequence_name
      JOIN pg_namespace n ON n.oid = seq.relnamespace AND n.nspname = s.sequence_schema
      LEFT JOIN pg_depend dep ON dep.objid = seq.oid AND dep.deptype = 'a'
      LEFT JOIN pg_class tbl ON tbl.oid = dep.refobjid
      LEFT JOIN pg_namespace tblns ON tblns.oid = tbl.relnamespace
      LEFT JOIN pg_attribute attr ON attr.attrelid = tbl.oid AND attr.attnum = dep.refobjsubid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("s.sequence_schema"))}
      ORDER BY s.sequence_schema, s.sequence_name
    `;
    const identitySequences = await sql<SequenceDefinition[]>`
      SELECT true AS is_identity, n.nspname AS sequence_schema, seq.relname AS sequence_name,
             format_type(options.seqtypid, NULL) AS data_type,
             options.seqstart::text AS start_value, options.seqmin::text AS minimum_value,
             options.seqmax::text AS maximum_value, options.seqincrement::text AS increment,
             CASE WHEN options.seqcycle THEN 'YES' ELSE 'NO' END AS cycle_option,
             owner_namespace.nspname AS owner_schema, owner.relname AS owner_table,
             attribute.attname AS owner_column
      FROM pg_sequence options
      JOIN pg_class seq ON seq.oid = options.seqrelid
      JOIN pg_namespace n ON n.oid = seq.relnamespace
      JOIN pg_depend dependency ON dependency.objid = seq.oid AND dependency.deptype = 'i'
        AND dependency.classid = 'pg_class'::regclass AND dependency.refclassid = 'pg_class'::regclass
      JOIN pg_class owner ON owner.oid = dependency.refobjid
      JOIN pg_namespace owner_namespace ON owner_namespace.oid = owner.relnamespace
      JOIN pg_attribute attribute ON attribute.attrelid = owner.oid AND attribute.attnum = dependency.refobjsubid
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      ORDER BY n.nspname, seq.relname
    `;
    const sequences = [...allSequences, ...identitySequences].filter(
      (seq) => !seq.owner_table || includedTableNames.has(tableKey(seq.owner_schema ?? "public", seq.owner_table)),
    );

    const schemas = new Set<string>(includedSchemas);
    for (const seq of sequences) schemas.add(seq.sequence_schema);
    const extraSchemas = [...schemas].filter((schemaName) => schemaName !== "public");
    if (extraSchemas.length > 0) {
      emit("-- Schemas");
      for (const schemaName of extraSchemas) {
        emitStatement(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schemaName)};`);
      }
      emit("");
    }

    for (const e of enums) {
      const labels = e.labels.map((l) => `'${l.replace(/'/g, "''")}'`).join(", ");
      emitStatement(`CREATE TYPE ${quoteQualifiedName(e.schema_name, e.typname)} AS ENUM (${labels});`);
    }
    if (enums.length > 0) emit("");

    const extensions = await sql<ExtensionDefinition[]>`
      SELECT
        e.extname AS extension_name,
        n.nspname AS schema_name
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname <> 'plpgsql'
      ORDER BY e.extname
    `;
    if (extensions.length > 0) {
      emit("-- Extensions");
      for (const extension of extensions) {
        emitStatement(
          `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(extension.extension_name)} WITH SCHEMA ${quoteIdentifier(extension.schema_name)};`,
        );
      }
      emit("");
    }

    if (sequences.length > 0) {
      emit("-- Sequences");
      for (const seq of sequences.filter(seq => !seq.is_identity)) {
        const qualifiedSequenceName = quoteQualifiedName(seq.sequence_schema, seq.sequence_name);
        emitStatement(`DROP SEQUENCE IF EXISTS ${qualifiedSequenceName} CASCADE;`);
        emitStatement(
          `CREATE SEQUENCE ${qualifiedSequenceName} AS ${seq.data_type} INCREMENT BY ${seq.increment} MINVALUE ${seq.minimum_value} MAXVALUE ${seq.maximum_value} START WITH ${seq.start_value}${seq.cycle_option === "YES" ? " CYCLE" : " NO CYCLE"};`,
        );
      }
      emit("");
    }

    // Get full CREATE TABLE DDL via column info
    for (const { schema_name, tablename } of tables) {
      const qualifiedTableName = quoteQualifiedName(schema_name, tablename);
      const columns = await sql<{
        column_name: string;
        data_type: string;
        udt_schema: string;
        udt_name: string;
        is_nullable: string;
        column_default: string | null;
        is_identity: string;
        identity_generation: "ALWAYS" | "BY DEFAULT" | null;
        character_maximum_length: number | null;
        numeric_precision: number | null;
        numeric_scale: number | null;
      }[]>`
        SELECT column_name, data_type, udt_schema, udt_name, is_nullable, column_default, is_identity, identity_generation,
               character_maximum_length, numeric_precision, numeric_scale
        FROM information_schema.columns
        WHERE table_schema = ${schema_name} AND table_name = ${tablename}
        ORDER BY ordinal_position
      `;

      emit(`-- Table: ${schema_name}.${tablename}`);
      emitStatement(`DROP TABLE IF EXISTS ${qualifiedTableName} CASCADE;`);

      const colDefs: string[] = [];
      for (const col of columns) {
        let typeStr: string;
        if (col.data_type === "USER-DEFINED") {
          typeStr = quoteQualifiedName(col.udt_schema, col.udt_name);
        } else if (col.data_type === "ARRAY") {
          const elementType = col.udt_name.replace(/^_/, "");
          typeStr = col.udt_schema === "pg_catalog"
            ? `${elementType}[]`
            : `${quoteQualifiedName(col.udt_schema, elementType)}[]`;
        } else if (col.data_type === "character varying") {
          typeStr = col.character_maximum_length
            ? `varchar(${col.character_maximum_length})`
            : "varchar";
        } else if (col.data_type === "numeric" && col.numeric_precision != null) {
          typeStr =
            col.numeric_scale != null
              ? `numeric(${col.numeric_precision}, ${col.numeric_scale})`
              : `numeric(${col.numeric_precision})`;
        } else {
          typeStr = col.data_type;
        }

        let def = `  "${col.column_name}" ${typeStr}`;
        if (col.is_identity === "YES") {
          const sequence = sequences.find(seq => seq.is_identity && seq.owner_schema === schema_name
            && seq.owner_table === tablename && seq.owner_column === col.column_name);
          if (!sequence || !col.identity_generation) throw new Error(`Missing identity sequence for ${schema_name}.${tablename}.${col.column_name}`);
          def += ` GENERATED ${col.identity_generation} AS IDENTITY (SEQUENCE NAME ${quoteQualifiedName(sequence.sequence_schema, sequence.sequence_name)} START WITH ${sequence.start_value} INCREMENT BY ${sequence.increment} MINVALUE ${sequence.minimum_value} MAXVALUE ${sequence.maximum_value} ${sequence.cycle_option === "YES" ? "CYCLE" : "NO CYCLE"})`;
        } else if (col.column_default != null) def += ` DEFAULT ${col.column_default}`;
        if (col.is_nullable === "NO") def += " NOT NULL";
        colDefs.push(def);
      }

      // Primary key
      const pk = await sql<{ constraint_name: string; column_names: string[] }[]>`
        SELECT c.conname AS constraint_name,
               array_agg(a.attname ORDER BY array_position(c.conkey, a.attnum)) AS column_names
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE n.nspname = ${schema_name} AND t.relname = ${tablename} AND c.contype = 'p'
        GROUP BY c.conname
      `;
      for (const p of pk) {
        const cols = p.column_names.map((c) => `"${c}"`).join(", ");
        colDefs.push(`  CONSTRAINT "${p.constraint_name}" PRIMARY KEY (${cols})`);
      }

      emit(`CREATE TABLE ${qualifiedTableName} (`);
      emit(colDefs.join(",\n"));
      emit(");");
      emitStatementBoundary();
      emit("");
    }

    const ownedSequences = sequences.filter((seq) => !seq.is_identity && seq.owner_table && seq.owner_column);
    if (ownedSequences.length > 0) {
      emit("-- Sequence ownership");
      for (const seq of ownedSequences) {
        emitStatement(
          `ALTER SEQUENCE ${quoteQualifiedName(seq.sequence_schema, seq.sequence_name)} OWNED BY ${quoteQualifiedName(seq.owner_schema ?? "public", seq.owner_table!)}.${quoteIdentifier(seq.owner_column!)};`,
        );
      }
      emit("");
    }

    // Unique constraints must exist before foreign keys that reference them.
    const allUniqueConstraints = await sql<{
      constraint_name: string;
      schema_name: string;
      tablename: string;
      column_names: string[];
    }[]>`
      SELECT c.conname AS constraint_name,
             n.nspname AS schema_name,
             t.relname AS tablename,
             array_agg(a.attname ORDER BY array_position(c.conkey, a.attnum)) AS column_names
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
      WHERE c.contype = 'u'
        AND ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      GROUP BY c.conname, n.nspname, t.relname
      ORDER BY n.nspname, t.relname, c.conname
    `;
    const uniques = allUniqueConstraints.filter((entry) => includedTableNames.has(tableKey(entry.schema_name, entry.tablename)));

    if (uniques.length > 0) {
      emit("-- Unique constraints");
      for (const u of uniques) {
        const cols = u.column_names.map((c) => `"${c}"`).join(", ");
        emitStatement(`ALTER TABLE ${quoteQualifiedName(u.schema_name, u.tablename)} ADD CONSTRAINT "${u.constraint_name}" UNIQUE (${cols});`);
      }
      emit("");
    }

    // Collect foreign keys now. Emit them after routines and standalone indexes
    // because PostgreSQL permits a non-constraint unique index to be the target
    // of a foreign key.
    const allForeignKeys = await sql<{
      constraint_name: string;
      source_schema: string;
      source_table: string;
      source_columns: string[];
      target_schema: string;
      target_table: string;
      target_columns: string[];
      update_rule: string;
      delete_rule: string;
    }[]>`
      SELECT
        c.conname AS constraint_name,
        srcn.nspname AS source_schema,
        src.relname AS source_table,
        array_agg(sa.attname ORDER BY key_columns.ordinal_position) AS source_columns,
        tgtn.nspname AS target_schema,
        tgt.relname AS target_table,
        array_agg(ta.attname ORDER BY key_columns.ordinal_position) AS target_columns,
        CASE c.confupdtype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS update_rule,
        CASE c.confdeltype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END AS delete_rule
      FROM pg_constraint c
      JOIN pg_class src ON src.oid = c.conrelid
      JOIN pg_namespace srcn ON srcn.oid = src.relnamespace
      JOIN pg_class tgt ON tgt.oid = c.confrelid
      JOIN pg_namespace tgtn ON tgtn.oid = tgt.relnamespace
      JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS key_columns(source_attnum, target_attnum, ordinal_position) ON true
      JOIN pg_attribute sa ON sa.attrelid = src.oid AND sa.attnum = key_columns.source_attnum
      JOIN pg_attribute ta ON ta.attrelid = tgt.oid AND ta.attnum = key_columns.target_attnum
      WHERE c.contype = 'f'
        AND ${sql.unsafe(nonSystemSchemaPredicate("srcn.nspname"))}
      GROUP BY c.conname, srcn.nspname, src.relname, tgtn.nspname, tgt.relname, c.confupdtype, c.confdeltype
      ORDER BY srcn.nspname, src.relname, c.conname
    `;
    const fks = allForeignKeys.filter(
      (fk) => includedTableNames.has(tableKey(fk.source_schema, fk.source_table))
        && includedTableNames.has(tableKey(fk.target_schema, fk.target_table)),
    );

    // JavaScript backups are used when a worktree seed filters or transforms
    // table data. Preserve user-defined routines before indexes because an
    // expression index may depend on a user-defined function.
    const routines = await sql<{ definition: string }[]>`
      SELECT pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
        AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass
            AND d.objid = p.oid
            AND d.deptype = 'e'
        )
      ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
    `;
    if (routines.length > 0) {
      emit("-- Functions and procedures");
      for (const routine of routines) {
        const definition = routine.definition.trimEnd();
        emitStatement(definition.endsWith(";") ? definition : `${definition};`);
      }
      emit("");
    }

    // Indexes (non-primary, non-unique-constraint)
    const allIndexes = await sql<{ schema_name: string; tablename: string; indexdef: string }[]>`
      SELECT schemaname AS schema_name, tablename, indexdef
      FROM pg_indexes
      WHERE ${sql.unsafe(nonSystemSchemaPredicate("schemaname"))}
        AND indexname NOT IN (
          SELECT conname FROM pg_constraint c
          JOIN pg_namespace n ON n.oid = c.connamespace
          WHERE n.nspname = pg_indexes.schemaname
        )
      ORDER BY schemaname, tablename, indexname
    `;
    const indexes = allIndexes.filter((entry) => includedTableNames.has(tableKey(entry.schema_name, entry.tablename)));

    if (indexes.length > 0) {
      emit("-- Indexes");
      for (const idx of indexes) {
        emitStatement(`${idx.indexdef};`);
      }
      emit("");
    }

    if (fks.length > 0) {
      emit("-- Foreign keys");
      for (const fk of fks) {
        const srcCols = fk.source_columns.map((c) => `"${c}"`).join(", ");
        const tgtCols = fk.target_columns.map((c) => `"${c}"`).join(", ");
        emitStatement(
          `ALTER TABLE ${quoteQualifiedName(fk.source_schema, fk.source_table)} ADD CONSTRAINT "${fk.constraint_name}" FOREIGN KEY (${srcCols}) REFERENCES ${quoteQualifiedName(fk.target_schema, fk.target_table)} (${tgtCols}) ON UPDATE ${fk.update_rule} ON DELETE ${fk.delete_rule};`,
        );
      }
      emit("");
    }

    // Dump data for each table
    for (const { schema_name, tablename } of tables) {
      const currentTableKey = tableKey(schema_name, tablename);
      const qualifiedTableName = quoteQualifiedName(schema_name, tablename);
      const overrideIdentity = identitySequences.some(seq => seq.owner_schema === schema_name && seq.owner_table === tablename);
      const count = await sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${qualifiedTableName}`);
      if (excludedTableNames.has(currentTableKey) || (count[0]?.n ?? 0) === 0) continue;

      // Get column info for this table
      const cols = await sql<{ column_name: string; data_type: string; udt_schema: string; udt_name: string }[]>`
        SELECT column_name, data_type, udt_schema, udt_name
        FROM information_schema.columns
        WHERE table_schema = ${schema_name} AND table_name = ${tablename}
        ORDER BY ordinal_position
      `;
      const colNames = cols.map((c) => `"${c.column_name}"`).join(", ");

      emit(`-- Data for: ${schema_name}.${tablename} (${count[0]!.n} rows)`);

      const nullifiedColumns = nullifiedColumnsByTable.get(currentTableKey) ?? new Set<string>();
      if (effectiveBackupEngine !== "javascript" && nullifiedColumns.size === 0) {
        emit(`COPY ${qualifiedTableName} (${colNames}) FROM stdin;`);
        await writer.writeRaw("\n");
        const copySql = postgres(opts.connectionString, { max: 1, connect_timeout: connectTimeout });
        try {
          const copyStream = await copySql
            .unsafe(`COPY ${qualifiedTableName} (${colNames}) TO STDOUT`)
            .readable();
          for await (const chunk of copyStream) {
            await writer.writeRaw(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          }
        } finally {
          await copySql.end();
        }
        await writer.writeRaw("\\.\n");
        emitStatementBoundary();
        emit("");
        continue;
      }

      const binaryArray = (column: (typeof cols)[number]) => column.data_type === "ARRAY"
        && column.udt_schema === "pg_catalog" && column.udt_name === "_bytea";
      const projection = cols.some(binaryArray) ? cols.map(column => binaryArray(column)
        ? `${quoteIdentifier(column.column_name)}::text AS ${quoteIdentifier(column.column_name)}`
        : quoteIdentifier(column.column_name)).join(", ") : "*";
      const rowCursor = sql
        .unsafe(`SELECT ${projection} FROM ${qualifiedTableName}`)
        .values()
        .cursor(BACKUP_DATA_CURSOR_ROWS) as AsyncIterable<unknown[][]>;
      for await (const rows of rowCursor) {
        for (const row of rows) {
          const values = row.map((rawValue, index) =>
            formatSqlValue(rawValue, cols[index]?.column_name, nullifiedColumns, cols[index]?.data_type),
          );
          emitStatement(`INSERT INTO ${qualifiedTableName} (${colNames})${overrideIdentity ? " OVERRIDING SYSTEM VALUE" : ""} VALUES (${values.join(", ")});`);
        }
        await writer.drain();
      }
      emit("");
    }

    const allTriggers = await sql<{
      schema_name: string;
      tablename: string;
      definition: string;
    }[]>`
      SELECT
        n.nspname AS schema_name,
        c.relname AS tablename,
        pg_get_triggerdef(t.oid, true) AS definition
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND ${sql.unsafe(nonSystemSchemaPredicate("n.nspname"))}
      ORDER BY n.nspname, c.relname, t.tgname
    `;
    const triggers = allTriggers.filter((entry) => (
      includedTableNames.has(tableKey(entry.schema_name, entry.tablename))
    ));
    if (triggers.length > 0) {
      emit("-- Triggers");
      for (const trigger of triggers) {
        emitStatement(`${trigger.definition};`);
      }
      emit("");
    }

    // Sequence values
    if (sequences.length > 0) {
      emit("-- Sequence values");
      for (const seq of sequences) {
        const qualifiedSequenceName = quoteQualifiedName(seq.sequence_schema, seq.sequence_name);
        const val = await sql.unsafe<{ last_value: string; is_called: boolean }[]>(
          `SELECT last_value::text, is_called FROM ${qualifiedSequenceName}`,
        );
        const skipSequenceValue =
          seq.owner_table !== null
            && excludedTableNames.has(seq.owner_table);
        if (val[0] && !skipSequenceValue) {
          emitStatement(`SELECT setval('${qualifiedSequenceName.replaceAll("'", "''")}', ${val[0].last_value}, ${val[0].is_called ? "true" : "false"});`);
        }
      }
      emit("");
    }

    emitStatement("COMMIT;");
    emit("");

    await writer.close();

    // Compress the temporary SQL file, verify the archive, then atomically
    // publish the final .sql.gz name. Partial files never match the backup
    // filename prefix and are never visible to retention.
    const sqlReadStream = createReadStream(tempSqlFile);
    const gzWriteStream = createWriteStream(tempBackupFile);
    await pipeline(sqlReadStream, createGzip(), gzWriteStream);
    await rm(tempSqlFile, { force: true });

    return await finalizeBackup();
  } catch (error) {
    await writer.abort();
    await rm(tempBackupFile, { force: true }).catch(() => {});
    await rm(tempSqlFile, { force: true }).catch(() => {});
    if (!committed && existsSync(backupFile)) {
      await rm(backupFile, { force: true }).catch(() => {});
    }
    throw error;
  } finally {
    await closeSql();
  }
}

export async function runDatabaseRestore(opts: RunDatabaseRestoreOptions): Promise<void> {
  const connectTimeout = Math.max(1, Math.trunc(opts.connectTimeoutSeconds ?? 5));
  let psqlRestoreError: unknown = null;
  try {
    await restoreWithPsql(opts, connectTimeout);
    return;
  } catch (error) {
    psqlRestoreError = error;
    if (!(await hasStatementBreakpoints(opts.backupFile))) {
      throw new Error(
        `Failed to restore ${basename(opts.backupFile)} with psql: ${sanitizeRestoreErrorMessage(error)}`,
      );
    }
  }

  const sql = postgres(opts.connectionString, { max: 1, connect_timeout: connectTimeout });

  try {
    await sql`SELECT 1`;
    for await (const statement of readRestoreStatements(opts.backupFile)) {
      await sql.unsafe(statement).execute();
    }
  } catch (error) {
    const statementPreview = typeof error === "object" && error !== null && typeof (error as Record<string, unknown>).query === "string"
      ? String((error as Record<string, unknown>).query)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith("--"))
      : null;
    const psqlMessage = psqlRestoreError === null ? "" : `; psql error: ${sanitizeRestoreErrorMessage(psqlRestoreError)}`;
    throw new Error(
      `Failed to restore ${basename(opts.backupFile)}: ${sanitizeRestoreErrorMessage(error)}${statementPreview ? ` [statement: ${statementPreview.slice(0, 120)}]` : ""}${psqlMessage}`,
    );
  } finally {
    await sql.end();
  }
}

export function formatDatabaseBackupResult(result: RunDatabaseBackupResult): string {
  const size = formatBackupSize(result.sizeBytes);
  const pruned = result.prunedCount > 0 ? `; pruned ${result.prunedCount} old backup(s)` : "";
  return `${result.backupFile} (${size}${pruned})`;
}
