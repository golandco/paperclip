import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  statusDecisions,
  type Db,
} from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../__tests__/helpers/external-test-database.js";
import { agentBlockingQuestionState } from "./blocked-question-answer.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKED_QUESTION_ANSWER_TEST_DATABASE_URL");
const postgres = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!postgres.supported)("agent blocking question state database boundary", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else database = await startEmbeddedPostgresTestDatabase("paperclip-blocked-question-answer");
    db = createDb(external ?? database!.connectionString, { idleTimeoutSeconds: 0, maxLifetimeSeconds: 0, connectTimeoutSeconds: 0 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture(options: {
    reasonCode?: string;
    decisionJson?: Record<string, unknown>;
    statusVersion?: number;
    descriptorAction?: string;
  } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const interactionId = randomUUID();
    const previousInteractionId = randomUUID();
    const decisionId = randomUUID();
    const blockedAt = new Date("2026-12-23T22:15:44.001Z");
    const resolvedAt = new Date("2026-12-24T08:45:48.449Z");
    await db.insert(companies).values({ id: companyId, name: "Blocked question", issuePrefix: "BQ" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Agent", adapterType: "opencode_local", status: "idle",
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "succeeded", runtimeMode: "legacy",
      contextSnapshot: { issueId, interactionId },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Wait for the answer", status: "blocked", assigneeAgentId: agentId,
      statusVersion: options.statusVersion ?? 10,
      blockedTransitionAt: blockedAt,
      unblockDescriptor: {
        owner: { agentId },
        action: options.descriptorAction ?? `Wait for the answer to interaction ${interactionId}`,
      },
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(statusDecisions).values({
        id: decisionId, companyId, issueId, runId, assessmentId: randomUUID(), decisionVersion: 1,
        policyVersion: "fixture", fromStatus: "blocked", toStatus: "blocked",
        reasonCode: options.reasonCode ?? "prior_status_terminal_preserved",
        decisionJson: options.decisionJson ?? {
          statusAction: "preserve", priorStatusVersion: 10, projectedStatusVersion: 10,
        },
        decisionDigest: randomUUID(), applicationState: "applied", appliedAt: new Date(),
      });
      await tx.insert(issueThreadInteractions).values([
        {
          id: interactionId, companyId, issueId, kind: "ask_user_questions", status: "answered",
          createdByAgentId: agentId, title: "Current question", payload: { version: 1, questions: [] },
          resolvedByUserId: "board-user", resolvedAt,
        },
        {
          id: previousInteractionId, companyId, issueId, kind: "ask_user_questions", status: "answered",
          createdByAgentId: agentId, title: "Earlier question", payload: { version: 1, questions: [] },
          resolvedByUserId: "board-user", resolvedAt: new Date("2026-12-24T08:44:00.000Z"),
        },
      ]);
    });
    await db.update(issues).set({ lastStatusDecisionId: decisionId }).where(eq(issues.id, issueId));
    return {
      companyId, agentId, issueId, interactionId, previousInteractionId, decisionId,
      context: (id = interactionId) => ({ issueId, mutation: "interaction", interactionId: id, interactionStatus: "answered" }),
    };
  }

  it("accepts the GOL-71 legacy comment-driven block for the exact answered question and authoritative status version", async () => {
    const f = await fixture();
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toEqual({ lastStatusDecisionId: f.decisionId, statusVersion: 10 });
  });

  it("rejects a stale older answer from the same agent while the descriptor names another question", async () => {
    const f = await fixture();
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(f.previousInteractionId),
    })).resolves.toBeNull();
  });

  it("rejects a descriptor that names a different question", async () => {
    const f = await fixture({ descriptorAction: "Wait for a different interaction 4ec7e3fc-15a9-470f-a308-b3a2f1af0db0" });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects manual_block even with the same agent-owned descriptor", async () => {
    const f = await fixture({
      reasonCode: "manual_block",
      decisionJson: { statusAction: "blocked", priorStatusVersion: 9, projectedStatusVersion: 10 },
    });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects a stale status version even when the descriptor and interaction still match", async () => {
    const f = await fixture();
    await db.update(issues).set({ statusVersion: 11 }).where(eq(issues.id, f.issueId));
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });
});
