import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, companies, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_STATUS_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
// Exact shape of a model-discovery child process key that runChildProcess
// records in the shared in-memory process registry.
const MODEL_PROBE_ID = "opencode-models-1798309894695-7bb790039c6e9";

describe.skipIf(!support.supported)("stranded agent status reconciliation", () => {
  let db: Db;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temporary = await startEmbeddedPostgresTestDatabase("agent-status-");
    db = createDb(external ?? temporary!.connectionString, {
      maxConnections: 4,
      idleTimeoutSeconds: 0,
      connectTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
  }, 30_000);

  beforeEach(async () => {
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function fixture() {
    const companyId = randomUUID();
    const old = new Date(Date.now() - 10 * 60_000);
    const [company] = await db.insert(companies).values({
      id: companyId,
      name: "Agent status reconciliation",
      issuePrefix: `AS${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: randomUUID(),
      requireBoardApprovalForNewAgents: false,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Stranded agent",
      status: "running",
      lifecycleState: "ready",
      adapterType: "process",
      updatedAt: old,
      lastHeartbeatAt: old,
    }).returning();
    return { company, agent, old };
  }

  it("keeps a live UUID run fenced when the process registry also holds a non-UUID probe id", async () => {
    const f = await fixture();
    const lease = new Date(Date.now() + 10 * 60_000);
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id,
      agentId: f.agent.id,
      status: "running",
      runtimeMode: "legacy",
      startedAt: f.old,
      updatedAt: f.old,
      controllerLeaseExpiresAt: lease,
    }).returning();
    const deadlines: number[] = [];

    const reconciled = await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(
      () => new Set([run.id, MODEL_PROBE_ID]),
      {
        companyId: f.company.id,
        agentId: f.agent.id,
        onDeferredDeadline: (at) => deadlines.push(at),
      },
    );

    expect(reconciled).toEqual([]);
    expect(deadlines).toContain(lease.getTime());
    const [current] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(current.status).toBe("running");
  });

  it("settles an agent once the run is terminal while a non-UUID probe id is still tracked", async () => {
    const f = await fixture();
    const finished = new Date(Date.now() - 6 * 60_000);
    await db.insert(heartbeatRuns).values({
      companyId: f.company.id,
      agentId: f.agent.id,
      status: "succeeded",
      runtimeMode: "legacy",
      startedAt: f.old,
      finishedAt: finished,
      updatedAt: finished,
      exitCode: 0,
    }).returning();

    const reconciled = await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(
      () => new Set([MODEL_PROBE_ID]),
      { companyId: f.company.id, agentId: f.agent.id },
    );

    expect(reconciled).toEqual([f.agent.id]);
    const [current] = await db.select().from(agents).where(eq(agents.id, f.agent.id));
    expect(current.status).toBe("idle");
  });

  it("defers instead of failing when the agent lock is held and only a non-UUID probe id is tracked", async () => {
    const f = await fixture();
    const finished = new Date(Date.now() - 6 * 60_000);
    await db.insert(heartbeatRuns).values({
      companyId: f.company.id,
      agentId: f.agent.id,
      status: "succeeded",
      runtimeMode: "legacy",
      startedAt: f.old,
      finishedAt: finished,
      updatedAt: finished,
      exitCode: 0,
    }).returning();
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const lock = db.transaction(async (tx) => {
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, f.agent.id)).for("update");
      locked();
      await held;
    });
    try {
      await ready;
      const deadlines: number[] = [];
      const before = Date.now();
      const reconciled = await createHeartbeatAgentStatus(db).reconcileStrandedAgentStatuses(
        () => new Set([MODEL_PROBE_ID]),
        {
          companyId: f.company.id,
          agentId: f.agent.id,
          onDeferredDeadline: (at) => deadlines.push(at),
        },
      );

      expect(reconciled).toEqual([]);
      expect(deadlines).toHaveLength(1);
      expect(deadlines[0]).toBeGreaterThanOrEqual(before + 29_000);
    } finally {
      release();
      await lock;
    }
  });
});
