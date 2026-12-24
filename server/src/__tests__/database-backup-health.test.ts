import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectDatabaseBackupHealth } from "../services/database-backup-health.js";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    fs.rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

describe("database backup health", () => {
  it("ignores hidden temporary archives when selecting the latest backup", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-backup-health-"));
    directories.push(directory);
    const now = new Date("2026-12-24T12:00:00.000Z");
    const visible = path.join(directory, "paperclip-20261224-100000.sql.gz");
    const hidden = path.join(directory, ".paperclip-backup-tmp-123-token.sql.gz");
    fs.writeFileSync(visible, "visible");
    fs.writeFileSync(hidden, "hidden");
    fs.utimesSync(visible, new Date("2026-12-24T10:00:00.000Z"), new Date("2026-12-24T10:00:00.000Z"));
    fs.utimesSync(hidden, new Date("2026-12-24T11:59:00.000Z"), new Date("2026-12-24T11:59:00.000Z"));

    const status = inspectDatabaseBackupHealth({
      enabled: true,
      backupDir: directory,
      maxAgeHours: 24,
      now,
    });

    expect(status.status).toBe("ok");
    expect(status.latestBackup?.name).toBe("paperclip-20261224-100000.sql.gz");
    expect(status.latestBackup?.sizeBytes).toBe(7);
  });
});
