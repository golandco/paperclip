import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireDatabaseBackupLock,
  BackupArchiveVerificationError,
  DatabaseBackupLockError,
  planDatabaseBackupPrune,
  pruneDatabaseBackups,
  verifyDatabaseBackupArchive,
} from "./backup-lib.js";

const directories: string[] = [];

function tempDir(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-backup-retention-"));
  directories.push(directory);
  return directory;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function expectIdleLockRecord(lockPath: string): void {
  const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
  expect(parsed.version).toBe(2);
  expect(parsed.state).toBe("idle");
  expect(typeof parsed.token).toBe("string");
}

afterEach(() => {
  while (directories.length > 0) {
    fs.rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

function writeBackup(
  directory: string,
  name: string,
  isoTime: string,
  content = "SELECT 1;\n",
): { name: string; path: string; sizeBytes: number } {
  const fileName = `paperclip-${name}.sql.gz`;
  const filePath = path.join(directory, fileName);
  const archive = gzipSync(content);
  fs.writeFileSync(filePath, archive);
  const mtime = new Date(isoTime);
  fs.utimesSync(filePath, mtime, mtime);
  return { name: fileName, path: filePath, sizeBytes: archive.length };
}

const compactGrid = { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 };

describe("database backup retention planning", () => {
  it("keeps 24 hourly backups, 7 daily points, 4 weekly points and 1 monthly point (36 steady-state files)", async () => {
    const directory = tempDir();
    const now = new Date("2026-12-24T14:30:00Z");
    const HOUR_MS = 60 * 60 * 1000;
    const DAY_MS = 24 * HOUR_MS;
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 19);
    const writeAt = (ms: number, suffix: string) => writeBackup(directory, `${stamp(ms)}-${suffix}`, new Date(ms).toISOString());
    let newestName = "";

    // 24 hourly backups inside the 24h window (newest becomes the pinned point).
    for (let hour = 0; hour < 24; hour += 1) {
      const file = writeAt(now.getTime() - 4 * 60_000 - hour * HOUR_MS, "hourly");
      if (hour === 0) newestName = file.name;
    }
    // 7 daily points with one same-day duplicate each.
    for (let day = 2; day <= 8; day += 1) {
      const primary = now.getTime() - day * DAY_MS;
      writeAt(primary, "daily");
      writeAt(primary - HOUR_MS, "daily-duplicate");
    }
    // 4 weekly points on distinct ISO weeks with one duplicate each.
    for (let week = 0; week < 4; week += 1) {
      const primary = now.getTime() - (17 + week * 9) * DAY_MS;
      writeAt(primary, "weekly");
      writeAt(primary - 2 * HOUR_MS, "weekly-duplicate");
    }
    // 1 monthly point with a duplicate in the same month.
    const monthly = now.getTime() - 80 * DAY_MS;
    writeAt(monthly, "monthly");
    writeAt(monthly - 2 * HOUR_MS, "monthly-duplicate");

    const totalFiles = 24 + 14 + 8 + 2;
    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now,
      dryRun: true,
    });

    expect(plan.blockedReason).toBeNull();
    expect(plan.pinnedLatestHealthy).toBe(newestName);
    expect(plan.keepCount).toBe(36);
    expect(plan.deleteCount).toBe(totalFiles - 36);
    expect(plan.keep.filter((entry) => entry.tier === "hourly")).toHaveLength(23);
    expect(plan.keep.filter((entry) => entry.tier === "daily")).toHaveLength(7);
    expect(plan.keep.filter((entry) => entry.tier === "weekly")).toHaveLength(4);
    expect(plan.keep.filter((entry) => entry.tier === "monthly")).toHaveLength(1);
    expect(plan.keep.filter((entry) => entry.tier === "pinned")).toHaveLength(1);
    expect(plan.keepBytes + plan.deleteBytes).toBe(
      plan.keep.reduce((sum, entry) => sum + entry.sizeBytes, 0)
        + plan.delete.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    );
    expect(plan.delete.every((entry) => entry.reason === "beyond_retention")).toBe(true);
  });

  it("keeps sparse daily points without collapsing the tier and removes same-day duplicates", async () => {
    const directory = tempDir();
    const files = [
      writeBackup(directory, "20260119-100000", "2026-01-19T10:00:00Z"),
      writeBackup(directory, "20260119-090000", "2026-01-19T09:00:00Z"),
      writeBackup(directory, "20260115-100000", "2026-01-15T10:00:00Z"),
      writeBackup(directory, "20260110-100000", "2026-01-10T10:00:00Z"),
      writeBackup(directory, "20260102-100000", "2026-01-02T10:00:00Z"),
      writeBackup(directory, "20251220-100000", "2025-12-20T10:00:00Z"),
      writeBackup(directory, "20251105-100000", "2025-11-05T10:00:00Z"),
      writeBackup(directory, "20251001-100000", "2025-10-01T10:00:00Z"),
      writeBackup(directory, "20250901-100000", "2025-09-01T10:00:00Z"),
      writeBackup(directory, "20250801-100000", "2025-08-01T10:00:00Z"),
    ];

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: { dailyDays: 7, weeklyWeeks: 2, monthlyMonths: 1 },
      hourlyRetentionHours: 24,
      now: new Date("2026-01-20T12:00:00Z"),
      dryRun: true,
    });

    expect(plan.pinnedLatestHealthy).toBe(files[0]!.name);
    expect(plan.delete.map((entry) => entry.name)).toEqual([files[1]!.name]);
    expect(plan.keep.map((entry) => entry.name)).toEqual(expect.arrayContaining([
      files[0]!.name,
      files[2]!.name,
      files[3]!.name,
      files[4]!.name,
      files[5]!.name,
      files[6]!.name,
      files[7]!.name,
      files[8]!.name,
      files[9]!.name,
    ]));
    expect(plan.keep.filter((entry) => entry.tier === "weekly")).toHaveLength(2);
  });

  it("uses the configured time zone for calendar day boundaries", async () => {
    const directory = tempDir();
    writeBackup(directory, "20261224-221000", "2026-12-24T22:10:00Z");
    writeBackup(directory, "20261223-220000", "2026-12-23T22:00:00Z");
    const boundary = writeBackup(directory, "20261223-203000", "2026-12-23T20:30:00Z");
    const options = {
      backupDir: directory,
      retention: { dailyDays: 3, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 1,
      now: new Date("2026-12-24T23:30:00Z"),
      dryRun: true,
    };

    const utcPlan = await planDatabaseBackupPrune({ ...options, retentionTimeZone: "UTC" });
    expect(utcPlan.delete.map((entry) => entry.name)).toEqual([boundary.name]);

    const moscowPlan = await planDatabaseBackupPrune({
      ...options,
      retentionTimeZone: "Europe/Moscow",
    });
    expect(moscowPlan.deleteCount).toBe(0);
    expect(moscowPlan.keepCount).toBe(3);
    expect(moscowPlan.keep.filter((entry) => entry.tier === "daily")).toHaveLength(2);

    await expect(planDatabaseBackupPrune({
      ...options,
      retentionTimeZone: "Not/A_Zone",
    })).rejects.toThrow(/Invalid backup retention time zone/);
  });

  it("handles DST calendar boundaries in America/New_York", async () => {
    const directory = tempDir();
    writeBackup(directory, "20260309-103000", "2026-03-09T10:30:00Z");
    writeBackup(directory, "20260308-053000", "2026-03-08T05:30:00Z");
    const beforeMidnight = writeBackup(directory, "20260308-043000", "2026-03-08T04:30:00Z");
    const options = {
      backupDir: directory,
      retention: { dailyDays: 3, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 1,
      now: new Date("2026-03-09T12:00:00Z"),
      dryRun: true,
    };

    const utcPlan = await planDatabaseBackupPrune({ ...options, retentionTimeZone: "UTC" });
    expect(utcPlan.delete.map((entry) => entry.name)).toEqual([beforeMidnight.name]);

    const newYorkPlan = await planDatabaseBackupPrune({
      ...options,
      retentionTimeZone: "America/New_York",
    });
    expect(newYorkPlan.deleteCount).toBe(0);
    expect(newYorkPlan.keepCount).toBe(3);
  });

  it("pins the newest healthy archive and pins explicit rollback copies", async () => {
    const directory = tempDir();
    const files = [
      writeBackup(directory, "20260119-100000", "2026-01-19T10:00:00Z"),
      writeBackup(directory, "20260119-090000", "2026-01-19T09:00:00Z"),
      writeBackup(directory, "20260117-100000", "2026-01-17T10:00:00Z"),
      writeBackup(directory, "20260115-100000", "2026-01-15T10:00:00Z"),
    ];
    const rollback = files[3]!;

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: { dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 24,
      now: new Date("2026-01-20T12:00:00Z"),
      pinnedBackupFiles: [rollback.name],
      dryRun: true,
    });

    expect(plan.pinnedLatestHealthy).toBe(files[0]!.name);
    const pinned = plan.keep.filter((entry) => entry.tier === "pinned");
    expect(pinned.map((entry) => entry.name)).toEqual(expect.arrayContaining([
      files[0]!.name,
      rollback.name,
    ]));
    expect(plan.keep.find((entry) => entry.name === rollback.name)?.reason).toBe("pinned_rollback");
    expect(fs.existsSync(rollback.path)).toBe(true);
  });

  it("blocks all deletions when a newer archive is corrupt and pins the latest healthy copy", async () => {
    const directory = tempDir();
    const healthy = writeBackup(directory, "20261223-100000", "2026-12-23T10:00:00Z");
    const corrupt = path.join(directory, "paperclip-20261224-100000.sql.gz");
    fs.writeFileSync(corrupt, "this is not a gzip archive");
    const corruptTime = new Date("2026-12-24T10:00:00Z");
    fs.utimesSync(corrupt, corruptTime, corruptTime);

    await expect(verifyDatabaseBackupArchive(healthy.path)).resolves.toMatchObject({ sizeBytes: healthy.sizeBytes });
    await expect(verifyDatabaseBackupArchive(corrupt)).rejects.toBeInstanceOf(BackupArchiveVerificationError);
    await expect(verifyDatabaseBackupArchive(corrupt)).rejects.toThrow(/failed verification/);

    const emptyArchive = path.join(directory, "paperclip-20261224-110000.sql.gz");
    fs.writeFileSync(emptyArchive, gzipSync(""));
    await expect(verifyDatabaseBackupArchive(emptyArchive)).rejects.toThrow(/contains no SQL/);

    const result = await pruneDatabaseBackups({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now: new Date("2026-12-24T12:00:00Z"),
    });

    expect(result.plan.blockedReason).toBe("newest_backup_failed_verification");
    expect(result.plan.pinnedLatestHealthy).toBe(healthy.name);
    expect(result.plan.deleteCount).toBe(0);
    expect(result.prunedCount).toBe(0);
    expect(fs.existsSync(healthy.path)).toBe(true);
    expect(fs.existsSync(corrupt)).toBe(true);
  });

  it("rejects a truncated gzip archive before it can be pinned", async () => {
    const directory = tempDir();
    const archive = gzipSync("SELECT 1;\n");
    const truncated = path.join(directory, "paperclip-20261224-120000.sql.gz");
    fs.writeFileSync(truncated, archive.subarray(0, archive.length - 4));

    await expect(verifyDatabaseBackupArchive(truncated)).rejects.toBeInstanceOf(BackupArchiveVerificationError);
    await expect(verifyDatabaseBackupArchive(truncated)).rejects.toThrow(/failed verification/);
  });

  it("keeps weekly and monthly points across ISO week-year and month boundaries", async () => {
    const directory = tempDir();
    const jan2 = writeBackup(directory, "20260102-100000", "2026-01-02T10:00:00Z");
    const dec31 = writeBackup(directory, "20251231-100000", "2025-12-31T10:00:00Z");
    const dec29 = writeBackup(directory, "20251229-100000", "2025-12-29T10:00:00Z");
    const dec28 = writeBackup(directory, "20251228-100000", "2025-12-28T10:00:00Z");
    const nov30 = writeBackup(directory, "20251130-100000", "2025-11-30T10:00:00Z");
    const oct31 = writeBackup(directory, "20251031-100000", "2025-10-31T10:00:00Z");

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: { dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 24,
      now: new Date("2026-01-10T12:00:00Z"),
      dryRun: true,
    });

    expect(plan.blockedReason).toBeNull();
    expect(plan.keep.find((entry) => entry.name === jan2.name)?.tier).toBe("pinned");
    expect(plan.keep.find((entry) => entry.name === dec28.name)?.tier).toBe("weekly");
    expect(plan.keep.find((entry) => entry.name === nov30.name)?.tier).toBe("monthly");
    expect(plan.delete.map((entry) => entry.name).sort()).toEqual(
      [dec31.name, dec29.name, oct31.name].sort(),
    );
  });

  it("blocks deletions when an explicit rollback pin fails verification", async () => {
    const directory = tempDir();
    writeBackup(directory, "20260119-100000", "2026-01-19T10:00:00Z");
    const duplicate = writeBackup(directory, "20260119-090000", "2026-01-19T09:00:00Z");
    writeBackup(directory, "20260118-100000", "2026-01-18T10:00:00Z");
    const pinned = path.join(directory, "paperclip-20260115-100000.sql.gz");
    fs.writeFileSync(pinned, "broken rollback copy");
    fs.utimesSync(pinned, new Date("2026-01-15T10:00:00Z"), new Date("2026-01-15T10:00:00Z"));

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: { dailyDays: 1, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 24,
      now: new Date("2026-01-20T12:00:00Z"),
      pinnedBackupFiles: [path.basename(pinned)],
      dryRun: true,
    });

    expect(plan.blockedReason).toBe("pinned_backup_failed_verification");
    expect(plan.deleteCount).toBe(0);
    expect(plan.warnings.some((warning) => warning.startsWith("pinned_archive_invalid:"))).toBe(true);
    expect(fs.existsSync(duplicate.path)).toBe(true);
    expect(fs.existsSync(pinned)).toBe(true);
  });

  it("blocks pruning when an explicit rollback pin is missing", async () => {
    const directory = tempDir();
    writeBackup(directory, "20260119-100000", "2026-01-19T10:00:00Z");

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now: new Date("2026-01-20T12:00:00Z"),
      pinnedBackupFiles: ["paperclip-20260101-000000.sql.gz"],
      dryRun: true,
    });

    expect(plan.blockedReason).toBe("pinned_backup_not_found");
    expect(plan.deleteCount).toBe(0);
    expect(plan.warnings).toContain("pinned_backup_not_found:paperclip-20260101-000000.sql.gz");
  });
});

describe("database backup prune apply, lock and dry-run", () => {
  it("dry-run reports the exact list and bytes without taking the lock or deleting files", async () => {
    const directory = tempDir();
    const files: Array<{ name: string; sizeBytes: number }> = [];
    for (let day = 1; day <= 19; day += 1) {
      const iso = `2026-01-${String(day).padStart(2, "0")}T10:00:00Z`;
      files.push(writeBackup(directory, `202601${String(day).padStart(2, "0")}-100000`, iso, `SELECT ${day};\n`));
    }
    const options = {
      backupDir: directory,
      retention: { dailyDays: 2, weeklyWeeks: 1, monthlyMonths: 1 },
      hourlyRetentionHours: 24,
      now: new Date("2026-01-20T12:00:00Z"),
    };

    const dry = await pruneDatabaseBackups({ ...options, dryRun: true });
    expect(dry.plan.dryRun).toBe(true);
    expect(dry.prunedCount).toBe(0);
    expect(dry.plan.deleteCount).toBe(16);
    expect(dry.plan.deleteBytes).toBe(
      dry.plan.delete.reduce((sum, entry) => sum + entry.sizeBytes, 0),
    );
    expect(fs.existsSync(path.join(directory, ".paperclip-backup.lock"))).toBe(false);
    for (const file of files) {
      expect(fs.existsSync(path.join(directory, file.name))).toBe(true);
    }

    const lock = await acquireDatabaseBackupLock(directory);
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const lockStatBefore = fs.statSync(lockPath);
    await expect(pruneDatabaseBackups(options)).rejects.toBeInstanceOf(DatabaseBackupLockError);
    await lock.release();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.statSync(lockPath).ino).toBe(lockStatBefore.ino);
    expectIdleLockRecord(lockPath);

    const applied = await pruneDatabaseBackups(options);
    expect(applied.prunedCount).toBe(16);
    expect(applied.prunedBytes).toBe(dry.plan.deleteBytes);
    for (const entry of dry.plan.delete) {
      expect(fs.existsSync(entry.path)).toBe(false);
    }
    for (const entry of dry.plan.keep) {
      expect(fs.existsSync(entry.path)).toBe(true);
    }
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.statSync(lockPath).ino).toBe(lockStatBefore.ino);
    expectIdleLockRecord(lockPath);
    expect(fs.readdirSync(directory).some((name) => name.startsWith(".paperclip-backup-tmp-"))).toBe(false);
  });

  it("overwrites a stale diagnostic record while preserving the stable lock inode", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1,
      pid: 2147483647,
      hostname: os.hostname(),
      token: "stale-token",
      startedAt: "2026-12-24T00:00:00.000Z",
    }), { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    const lock = await acquireDatabaseBackupLock(directory);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expect(fs.readFileSync(lockPath, "utf8")).not.toContain("stale-token");
    await lock.release();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
  });

  it("fails closed when a live legacy O_EXCL owner record is present", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const legacyRecord = JSON.stringify({
      version: 1,
      pid: process.pid,
      hostname: os.hostname(),
      token: "legacy-live-owner",
      startedAt: "2026-12-24T00:00:00.000Z",
    });
    fs.writeFileSync(lockPath, legacyRecord, { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    await expect(acquireDatabaseBackupLock(directory)).rejects.toMatchObject({
      name: "DatabaseBackupLockError",
      message: expect.stringContaining("live legacy owner"),
    });
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(legacyRecord);
    // The failed acquisition must release its kernel flock on the same inode:
    // replace only the diagnostic record with a dead one (same inode) and
    // reacquire without unlinking/replacing the pathname.
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1,
      pid: 2147483647,
      hostname: os.hostname(),
      token: "dead-owner",
      startedAt: "2026-12-24T00:00:00.000Z",
    }));
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    const lock = await acquireDatabaseBackupLock(directory);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    await lock.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
  });

  it("fails closed on a fresh empty legacy O_EXCL lock file", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, "", { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    await expect(acquireDatabaseBackupLock(directory)).rejects.toThrow(/empty.*legacy O_EXCL/);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expect(fs.readFileSync(lockPath, "utf8")).toBe("");
  });

  it("fails closed on an unparseable or partial legacy lock record", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const partial = '{"version":1,"pid":';
    fs.writeFileSync(lockPath, partial, { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    await expect(acquireDatabaseBackupLock(directory)).rejects.toThrow(/unparseable\/partial/);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(partial);
  });

  it("fails closed for a cross-host legacy record even when bootId differs", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const crossHostRecord = JSON.stringify({
      version: 1,
      pid: process.pid,
      hostname: "other-host.invalid",
      bootId: "foreign-boot-id",
      token: "cross-host-live-owner",
      startedAt: "2026-12-24T00:00:00.000Z",
    });
    fs.writeFileSync(lockPath, crossHostRecord, { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    await expect(acquireDatabaseBackupLock(directory)).rejects.toMatchObject({
      name: "DatabaseBackupLockError",
      message: expect.stringContaining("live legacy owner"),
    });
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(crossHostRecord);
  });

  it("replaces a stale v2 held marker after kernel flock proves it stale", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 2,
      state: "held",
      pid: process.pid,
      hostname: os.hostname(),
      token: "leftover-held-marker",
      startedAt: "2026-12-24T00:00:00.000Z",
    }), { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    const lock = await acquireDatabaseBackupLock(directory);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    await lock.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
  });

  it("fails closed when the lock path is a symbolic link", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const target = path.join(directory, "target.txt");
    fs.writeFileSync(target, "do-not-touch", { mode: 0o600 });
    fs.symlinkSync(target, lockPath);

    await expect(acquireDatabaseBackupLock(directory)).rejects.toThrow(/symbolic link/);
    expect(fs.readFileSync(target, "utf8")).toBe("do-not-touch");
    expect(fs.lstatSync(lockPath).isSymbolicLink()).toBe(true);
  });

  it("rejects acquisition if the lock pathname is replaced after open", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 2,
      state: "idle",
      pid: 2147483647,
      hostname: os.hostname(),
      token: "initial-idle",
      startedAt: "2026-12-24T00:00:00.000Z",
    }), { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;
    const opened = deferred();
    const gate = deferred();
    const contender = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        opened.resolve();
        await gate.promise;
      },
    });
    await opened.promise;

    // Simulate a legacy unlink/replace: move a new inode onto the pathname and
    // let a fresh winner lock it while the delayed contender still holds old.
    const replacementPath = path.join(directory, "replacement.lock");
    fs.writeFileSync(replacementPath, JSON.stringify({
      version: 2,
      state: "idle",
      pid: 2147483647,
      hostname: os.hostname(),
      token: "replacement-idle",
      startedAt: "2026-12-24T00:00:00.000Z",
    }), { mode: 0o600 });
    fs.renameSync(replacementPath, lockPath);
    const replacementInode = fs.statSync(lockPath).ino;
    expect(replacementInode).not.toBe(originalInode);
    const winner = await acquireDatabaseBackupLock(directory);

    gate.resolve();
    await expect(contender).rejects.toThrow(/replaced while acquiring stable lock inode/);
    expect(fs.statSync(lockPath).ino).toBe(replacementInode);
    await winner.release();
    expect(fs.statSync(lockPath).ino).toBe(replacementInode);
    expectIdleLockRecord(lockPath);
  });

  it("rejects acquisition if the lock pathname disappears after open", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 2,
      state: "idle",
      pid: 2147483647,
      hostname: os.hostname(),
      token: "initial-idle",
      startedAt: "2026-12-24T00:00:00.000Z",
    }), { mode: 0o600 });
    const opened = deferred();
    const gate = deferred();
    const contender = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        opened.resolve();
        await gate.promise;
      },
    });
    await opened.promise;
    fs.unlinkSync(lockPath);
    gate.resolve();
    await expect(contender).rejects.toThrow(/disappeared while acquiring stable lock inode/);
    // Failure must not recreate or leave a lock pathname.
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("rejects a second contender while a live OS lock is held", async () => {
    const directory = tempDir();
    const lock = await acquireDatabaseBackupLock(directory);
    const inode = fs.statSync(lock.lockPath).ino;

    await expect(acquireDatabaseBackupLock(directory)).rejects.toBeInstanceOf(DatabaseBackupLockError);
    expect(fs.existsSync(lock.lockPath)).toBe(true);

    await lock.release();
    expect(fs.existsSync(lock.lockPath)).toBe(true);
    expect(fs.statSync(lock.lockPath).ino).toBe(inode);
    expectIdleLockRecord(lock.lockPath);
  });

  it("elects exactly one winner when two contenders reclaim one stale record", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1,
      pid: 2147483647,
      hostname: os.hostname(),
      token: "shared-stale",
      startedAt: "2026-12-22T00:00:00.000Z",
    }), { mode: 0o600 });
    const originalInode = fs.statSync(lockPath).ino;

    const results = await Promise.allSettled([
      acquireDatabaseBackupLock(directory, { now: new Date("2026-12-24T12:00:00.000Z") }),
      acquireDatabaseBackupLock(directory, { now: new Date("2026-12-24T12:00:00.000Z") }),
    ]);
    const winners = results.filter((result) => result.status === "fulfilled");
    const losers = results.filter((result) => result.status === "rejected") as PromiseRejectedResult[];
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.reason).toBeInstanceOf(DatabaseBackupLockError);
    const winner = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireDatabaseBackupLock>>>).value;
    // The loser must not have removed or replaced the winner's stable inode.
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    await expect(acquireDatabaseBackupLock(directory)).rejects.toBeInstanceOf(DatabaseBackupLockError);
    await winner.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
    expect(fs.readdirSync(directory)).toEqual([".paperclip-backup.lock"]);
  });

  it("allows a new acquisition after release and preserves the same lock inode", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const first = await acquireDatabaseBackupLock(directory);
    const inode = fs.statSync(lockPath).ino;
    await first.release();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.statSync(lockPath).ino).toBe(inode);

    const second = await acquireDatabaseBackupLock(directory);
    expect(fs.statSync(lockPath).ino).toBe(inode);
    await second.release();
    expect(fs.statSync(lockPath).ino).toBe(inode);
    expectIdleLockRecord(lockPath);
  });

  it("delayed-open split-brain regression: a contender waiting on the old inode cannot join a new winner", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const ownerA = await acquireDatabaseBackupLock(directory);
    const originalInode = fs.statSync(lockPath).ino;
    const openedB = deferred();
    const gateB = deferred();
    const contenderB = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        openedB.resolve();
        await gateB.promise;
      },
    });
    await openedB.promise;

    // A releases while B already has the old inode open but has not flocked it.
    await ownerA.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    const winnerC = await acquireDatabaseBackupLock(directory);
    expect(fs.statSync(lockPath).ino).toBe(originalInode);

    gateB.resolve();
    const contenderBResult = await Promise.allSettled([contenderB]);
    expect(contenderBResult[0]!.status).toBe("rejected");
    expect((contenderBResult[0] as PromiseRejectedResult).reason).toBeInstanceOf(DatabaseBackupLockError);
    // C still owns the only lock; no second winner exists.
    await expect(acquireDatabaseBackupLock(directory)).rejects.toBeInstanceOf(DatabaseBackupLockError);
    await winnerC.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
  });

  it("three delayed contenders elect exactly one winner on the same stable inode", async () => {
    const directory = tempDir();
    const lockPath = path.join(directory, ".paperclip-backup.lock");
    const ownerA = await acquireDatabaseBackupLock(directory);
    const originalInode = fs.statSync(lockPath).ino;
    const openedB = deferred();
    const openedC = deferred();
    const openedD = deferred();
    const gateB = deferred();
    const gateC = deferred();
    const gateD = deferred();
    const contenderB = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        openedB.resolve();
        await gateB.promise;
      },
    });
    const contenderC = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        openedC.resolve();
        await gateC.promise;
      },
    });
    const contenderD = acquireDatabaseBackupLock(directory, {
      onLockFileOpened: async () => {
        openedD.resolve();
        await gateD.promise;
      },
    });
    await Promise.all([openedB.promise, openedC.promise, openedD.promise]);
    await ownerA.release();

    gateB.resolve();
    const winnerB = await contenderB;
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    gateC.resolve();
    gateD.resolve();
    const results = await Promise.allSettled([contenderC, contenderD]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    for (const result of results) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(DatabaseBackupLockError);
    }
    await expect(acquireDatabaseBackupLock(directory)).rejects.toBeInstanceOf(DatabaseBackupLockError);
    await winnerB.release();
    expect(fs.statSync(lockPath).ino).toBe(originalInode);
    expectIdleLockRecord(lockPath);
  });

  it("keeps PAPERCLIP_DB_BACKUP_PINNED_FILES when the CLI passes an empty pin array", async () => {
    const directory = tempDir();
    const newest = writeBackup(directory, "20260119-100000", "2026-01-19T10:00:00.000Z");
    const pinned = writeBackup(directory, "20260101-100000", "2026-01-01T10:00:00.000Z");
    const previous = process.env.PAPERCLIP_DB_BACKUP_PINNED_FILES;
    process.env.PAPERCLIP_DB_BACKUP_PINNED_FILES = pinned.name;
    try {
      const plan = await planDatabaseBackupPrune({
        backupDir: directory,
        retention: compactGrid,
        hourlyRetentionHours: 24,
        now: new Date("2026-01-20T12:00:00.000Z"),
        pinnedBackupFiles: [],
        dryRun: true,
      });
      expect(plan.pinnedLatestHealthy).toBe(newest.name);
      const keptPin = plan.keep.find((entry) => entry.name === pinned.name);
      expect(keptPin?.tier).toBe("pinned");
      expect(keptPin?.reason).toBe("pinned_rollback");
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_DB_BACKUP_PINNED_FILES;
      else process.env.PAPERCLIP_DB_BACKUP_PINNED_FILES = previous;
    }
  });

  it("blocks pruning when a corrupt archive is newer than the caller-verified file", async () => {
    const directory = tempDir();
    const healthyOld = writeBackup(directory, "20261223-100000", "2026-12-23T10:00:00.000Z");
    const corrupt = path.join(directory, "paperclip-20261224-100000.sql.gz");
    fs.writeFileSync(corrupt, "this is not gzip");
    fs.utimesSync(corrupt, new Date("2026-12-24T10:00:00.000Z"), new Date("2026-12-24T10:00:00.000Z"));

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now: new Date("2026-12-24T12:00:00.000Z"),
      verifiedBackupFile: healthyOld.path,
      dryRun: true,
    });

    expect(plan.blockedReason).toBe("newest_backup_failed_verification");
    expect(plan.pinnedLatestHealthy).toBe(healthyOld.name);
    expect(plan.deleteCount).toBe(0);
  });

  it("blocks pruning when corrupt-new, healthy-newer, then verified file all exist", async () => {
    const directory = tempDir();
    const corrupt = path.join(directory, "paperclip-20261224-120000.sql.gz");
    fs.writeFileSync(corrupt, "this is not gzip");
    fs.utimesSync(corrupt, new Date("2026-12-24T12:00:00.000Z"), new Date("2026-12-24T12:00:00.000Z"));
    writeBackup(directory, "20261224-110000", "2026-12-24T11:00:00.000Z");
    const verified = writeBackup(directory, "20261224-100000", "2026-12-24T10:00:00.000Z");
    writeBackup(directory, "20261220-100000", "2026-12-20T10:00:00.000Z");

    const plan = await planDatabaseBackupPrune({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now: new Date("2026-12-24T13:00:00.000Z"),
      verifiedBackupFile: verified.path,
      dryRun: true,
    });

    expect(plan.blockedReason).toBe("newest_backup_failed_verification");
    expect(plan.deleteCount).toBe(0);
  });

  it("removes orphan hidden temp backups older than the grace period under the lock", async () => {
    const directory = tempDir();
    const oldTemp = path.join(directory, ".paperclip-backup-tmp-1-dead.sql.gz");
    const freshTemp = path.join(directory, ".paperclip-backup-tmp-2-live.sql.gz");
    fs.writeFileSync(oldTemp, "old temp");
    fs.writeFileSync(freshTemp, "fresh temp");
    const old = new Date("2026-12-22T00:00:00.000Z");
    const fresh = new Date("2026-12-24T11:30:00.000Z");
    fs.utimesSync(oldTemp, old, old);
    fs.utimesSync(freshTemp, fresh, fresh);

    const result = await pruneDatabaseBackups({
      backupDir: directory,
      retention: compactGrid,
      hourlyRetentionHours: 24,
      now: new Date("2026-12-24T12:00:00.000Z"),
    });

    expect(result.prunedCount).toBe(0);
    expect(fs.existsSync(oldTemp)).toBe(false);
    expect(fs.existsSync(freshTemp)).toBe(true);
  });
});
