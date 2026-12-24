import { existsSync } from "node:fs";
import {
  DatabaseBackupLockError,
  formatDatabaseBackupResult,
  runDatabaseBackup,
  type BackupRetentionPolicy,
} from "@paperclipai/db";
import { conflict } from "../errors.js";
import type { InstanceDatabaseBackupRunResult, InstanceDatabaseBackupTrigger } from "../routes/instance-database-backups.js";
import { beginIdleTrackedWork } from "./task-admission.js";
import { clearIdleBackupWakeRequired, idleBackupWakeMarker, markIdleBackupWakeRequired, verifyIdleDatabaseBackup } from "./idle-database-backup.js";

type BackupLogger = {
  info: (details: object, message: string) => void;
  warn: (message: string) => void;
  error: (details: object, message: string) => void;
};

export function createDatabaseBackupOwner(options: {
  connectionString: string;
  backupDir: string;
  getRetention: () => Promise<BackupRetentionPolicy>;
  logger: BackupLogger;
}) {
  let databaseBackupInFlight = false;
  return async (
    trigger: InstanceDatabaseBackupTrigger,
  ): Promise<InstanceDatabaseBackupRunResult | null> => {
    if (databaseBackupInFlight) {
      const message = "Database backup already in progress";
      if (trigger === "scheduled") {
        options.logger.warn("Skipping scheduled database backup because a previous backup is still running");
        return null;
      }
      throw conflict(message);
    }

    databaseBackupInFlight = true;
    const finishIdleBackup = beginIdleTrackedWork();
    const startedAt = new Date();
    const startedAtMs = Date.now();
    const label = trigger === "manual" ? "Manual" : trigger === "idle" ? "Pre-sleep" : "Automatic";
    try {
      if (trigger === "idle") await markIdleBackupWakeRequired(options.backupDir);
      options.logger.info({ backupDir: options.backupDir, trigger }, `${label} database backup starting`);
      const retention = await options.getRetention();
      const verifyCheckpoint = trigger === "idle" || existsSync(idleBackupWakeMarker(options.backupDir));

      const result = await runDatabaseBackup({
        connectionString: options.connectionString,
        backupDir: options.backupDir,
        retention,
        filenamePrefix: "paperclip",
        verifyBeforePrune: verifyCheckpoint ? verifyIdleDatabaseBackup : undefined,
        onPrunePlan: (plan) => {
          options.logger.info(
            {
              event: "database_backup.prune_plan",
              dryRun: plan.dryRun,
              blockedReason: plan.blockedReason,
              pinnedLatestHealthy: plan.pinnedLatestHealthy,
              retention: plan.retention,
              hourlyRetentionHours: plan.hourlyRetentionHours,
              timeZone: plan.timeZone,
              keepCount: plan.keepCount,
              keepBytes: plan.keepBytes,
              deleteCount: plan.deleteCount,
              deleteBytes: plan.deleteBytes,
              delete: plan.delete.map((entry) => ({
                name: entry.name,
                sizeBytes: entry.sizeBytes,
                mtime: entry.mtime,
                tier: entry.tier,
                reason: entry.reason,
              })),
              warnings: plan.warnings,
            },
            "Database backup prune plan",
          );
        },
      });
      if (verifyCheckpoint) {
        if (trigger !== "idle") await clearIdleBackupWakeRequired(options.backupDir);
      }
      const finishedAt = new Date();
      const response: InstanceDatabaseBackupRunResult = {
        ...result,
        trigger,
        backupDir: options.backupDir,
        retention,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: Date.now() - startedAtMs,
      };
      options.logger.info(
        {
          backupFile: result.backupFile,
          sizeBytes: result.sizeBytes,
          prunedCount: result.prunedCount,
          backupDir: options.backupDir,
          retention,
          trigger,
          durationMs: response.durationMs,
        },
        `${label} database backup complete: ${formatDatabaseBackupResult(result)}`,
      );
      return response;
    } catch (err) {
      if (err instanceof DatabaseBackupLockError) {
        options.logger.warn(
          `${label} database backup skipped because another backup holds the lock: ${err.message}`,
        );
        if (trigger === "manual") throw conflict(err.message);
        return null;
      }
      options.logger.error({ err, backupDir: options.backupDir, trigger }, `${label} database backup failed`);
      throw err;
    } finally {
      databaseBackupInFlight = false;
      finishIdleBackup();
    }
  };
}
