import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { formatDatabaseBackupResult, planDatabaseBackupPrune, runDatabaseBackup, type BackupPrunePlan } from "@paperclipai/db";
import {
  expandHomePrefix,
  resolveDefaultBackupDir,
  resolvePaperclipInstanceId,
} from "../config/home.js";
import { readConfig, resolveConfigPath } from "../config/store.js";
import { printPaperclipCliBanner } from "../utils/banner.js";

type DbBackupOptions = {
  config?: string;
  dir?: string;
  retentionDays?: number;
  filenamePrefix?: string;
  json?: boolean;
  prunePreview?: boolean;
  pruneDryRun?: boolean;
  hourlyHours?: number;
  timeZone?: string;
  pin?: string[];
};

function resolveConnectionString(configPath?: string): { value: string; source: string } {
  const envUrl = process.env.DATABASE_URL?.trim();
  if (envUrl) return { value: envUrl, source: "DATABASE_URL" };

  const config = readConfig(configPath);
  if (config?.database.mode === "postgres" && config.database.connectionString?.trim()) {
    return { value: config.database.connectionString.trim(), source: "config.database.connectionString" };
  }

  const port = config?.database.embeddedPostgresPort ?? 54329;
  return {
    value: `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`,
    source: `embedded-postgres@${port}`,
  };
}

function normalizeRetentionDays(value: number | undefined, fallback: number): number {
  const candidate = value ?? fallback;
  if (!Number.isInteger(candidate) || candidate < 1) {
    throw new Error(`Invalid retention days '${String(candidate)}'. Use a positive integer.`);
  }
  return candidate;
}

function normalizeHourlyHours(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid hourly retention hours '${String(value)}'. Use a positive integer.`);
  }
  return value;
}

function printPrunePlan(plan: BackupPrunePlan): void {
  console.log(
    `Prune plan (${plan.dryRun ? "dry-run" : "apply"}): ${plan.backupDir}`,
  );
  console.log(
    `Policy: last ${plan.hourlyRetentionHours}h hourly, daily ${plan.retention.dailyDays}, `
    + `weekly ${plan.retention.weeklyWeeks}, monthly ${plan.retention.monthlyMonths}; `
    + `time zone ${plan.timeZone}`,
  );
  console.log(`Pinned latest healthy backup: ${plan.pinnedLatestHealthy ?? "none"}`);
  console.log(`Keep: ${plan.keepCount} file(s), ${plan.keepBytes} bytes`);
  console.log(`Delete: ${plan.deleteCount} file(s), ${plan.deleteBytes} bytes`);
  if (plan.blockedReason) console.log(`Blocked: ${plan.blockedReason}`);
  for (const warning of plan.warnings) console.log(`Warning: ${warning}`);
  for (const entry of plan.delete) {
    console.log(`DELETE\t${entry.sizeBytes}\t${entry.mtime}\t${entry.name}\t${entry.reason}`);
  }
  for (const entry of plan.keep) {
    console.log(`KEEP\t${entry.sizeBytes}\t${entry.mtime}\t${entry.name}\t${entry.tier ?? "none"}\t${entry.reason}`);
  }
}

function resolveBackupDir(raw: string): string {
  return path.resolve(expandHomePrefix(raw.trim()));
}

export async function dbBackupCommand(opts: DbBackupOptions): Promise<void> {
  printPaperclipCliBanner();
  p.intro(pc.bgCyan(pc.black(" paperclip db:backup ")));

  const configPath = resolveConfigPath(opts.config);
  const config = readConfig(opts.config);
  const defaultDir = resolveDefaultBackupDir(resolvePaperclipInstanceId());
  const configuredDir = opts.dir?.trim() || config?.database.backup.dir || defaultDir;
  const backupDir = resolveBackupDir(configuredDir);
  const retentionDays = normalizeRetentionDays(
    opts.retentionDays,
    opts.prunePreview ? 7 : (config?.database.backup.retentionDays ?? 30),
  );
  const hourlyHours = normalizeHourlyHours(opts.hourlyHours);
  const filenamePrefix = opts.filenamePrefix?.trim() || "paperclip";
  const pinnedBackupFiles = (opts.pin ?? []).map((value) => value.trim()).filter(Boolean);
  const retention = { dailyDays: retentionDays, weeklyWeeks: 4, monthlyMonths: 1 };

  p.log.message(pc.dim(`Config: ${configPath}`));
  p.log.message(pc.dim(`Backup dir: ${backupDir}`));
  p.log.message(pc.dim(`Retention: ${retentionDays} day(s)`));
  if (opts.prunePreview && opts.retentionDays === undefined) {
    p.log.message(pc.dim(
      "Preview uses the server default daily retention (7); pass --retention-days to match a customized board setting.",
    ));
  }

  if (opts.prunePreview) {
    const plan = await planDatabaseBackupPrune({
      backupDir,
      filenamePrefix,
      retention,
      hourlyRetentionHours: hourlyHours,
      retentionTimeZone: opts.timeZone,
      pinnedBackupFiles,
      dryRun: true,
    });
    if (opts.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      printPrunePlan(plan);
    }
    if (plan.blockedReason) {
      throw new Error(`Prune preview blocked: ${plan.blockedReason}`);
    }
    p.outro(pc.green("Prune preview completed; no files changed."));
    return;
  }

  const connection = resolveConnectionString(opts.config);
  p.log.message(pc.dim(`Connection source: ${connection.source}`));

  const spinner = p.spinner();
  spinner.start("Creating database backup...");
  try {
    const result = await runDatabaseBackup({
      connectionString: connection.value,
      backupDir,
      retention,
      filenamePrefix,
      hourlyRetentionHours: hourlyHours,
      retentionTimeZone: opts.timeZone,
      pinnedBackupFiles,
      pruneDryRun: opts.pruneDryRun,
    });
    spinner.stop(`Backup saved: ${formatDatabaseBackupResult(result)}`);

    if (opts.pruneDryRun && result.prunePlan) {
      printPrunePlan(result.prunePlan);
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            backupFile: result.backupFile,
            sizeBytes: result.sizeBytes,
            prunedCount: result.prunedCount,
            backupDir,
            retentionDays,
            connectionSource: connection.source,
            prunePlan: result.prunePlan,
          },
          null,
          2,
        ),
      );
    }
    p.outro(pc.green("Backup completed."));
  } catch (err) {
    spinner.stop(pc.red("Backup failed."));
    throw err;
  }
}
