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
import {
  AGENT_PENDING_QUESTION_PROVENANCE,
} from "./blocked-question-proof.js";
import { agentBlockingQuestionState, questionsAwaitedByAgentBlock } from "./blocked-question-answer.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_BLOCKED_QUESTION_ANSWER_TEST_DATABASE_URL");
const postgres = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// Exact GOL-71 values: question created before the block, answered after it.
const GOL71_AGENT_ID = "fccae984-7320-4b3f-b1e3-361e33715cc6";
const GOL71_INTERACTION_ID = "2cac15d6-3c8e-4053-8f7d-56f1442d8636";
const BLOCKED_AT = new Date("2026-12-23T22:15:44.001Z");
const CREATED_AT = new Date("2026-12-23T22:15:24.014Z");
const RESOLVED_AT = new Date("2026-12-24T08:45:48.449Z");
const GOL71_ACTION = `Ждать ответа Евгения на адресованный вопрос GOL-71 (interaction ${GOL71_INTERACTION_ID}): разрешить оба шага, только restricted DB-туннель или HOLD.`;
const CANONICAL_WAIT_ACTION = `Wait for the owner's answer to interaction ${GOL71_INTERACTION_ID}`;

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
    mode?: "legacy" | "structured";
    reasonCode?: string;
    decisionJson?: Record<string, unknown>;
    statusVersion?: number;
    descriptor?: unknown;
    interactionCreatedAt?: Date;
    resolvedAt?: Date;
    continuationPolicy?: string;
  } = {}) {
    const mode = options.mode ?? "legacy";
    const companyId = randomUUID();
    const agentId = GOL71_AGENT_ID;
    const issueId = randomUUID();
    const runId = randomUUID();
    const interactionId = GOL71_INTERACTION_ID;
    const previousInteractionId = randomUUID();
    const decisionId = randomUUID();
    const blockedAt = BLOCKED_AT;
    const interactionCreatedAt = options.interactionCreatedAt ?? CREATED_AT;
    const resolvedAt = options.resolvedAt ?? RESOLVED_AT;
    const descriptor = options.descriptor ?? (
      mode === "legacy"
        ? { owner: { agentId }, action: GOL71_ACTION }
        : { owner: { agentId }, action: CANONICAL_WAIT_ACTION }
    );
    const decisionJson = options.decisionJson ?? (
      mode === "legacy"
        ? {
            statusAction: "preserve",
            priorStatusVersion: 10,
            projectedStatusVersion: 10,
            unblockDescriptor: null,
          }
        : {
            statusAction: "blocked",
            priorStatusVersion: 9,
            projectedStatusVersion: 10,
            awaitingInteractionIds: [interactionId],
            awaitingInteractionProvenance: AGENT_PENDING_QUESTION_PROVENANCE,
            unblockDescriptor: descriptor,
          }
    );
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
      unblockDescriptor: descriptor as never,
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.insert(statusDecisions).values({
        id: decisionId, companyId, issueId, runId, assessmentId: randomUUID(), decisionVersion: 1,
        policyVersion: "fixture", fromStatus: mode === "legacy" ? "blocked" : "in_progress", toStatus: "blocked",
        reasonCode: options.reasonCode ?? (mode === "legacy" ? "prior_status_terminal_preserved" : "current_track_blocker_waiting"),
        decisionJson,
        decisionDigest: randomUUID(), applicationState: "applied", appliedAt: new Date(),
      });
      await tx.insert(issueThreadInteractions).values([
        {
          id: interactionId, companyId, issueId, kind: "ask_user_questions", status: "answered",
          continuationPolicy: options.continuationPolicy ?? "wake_assignee",
          createdByAgentId: agentId, title: "Current question", payload: { version: 1, questions: [] },
          resolvedByUserId: "board-user", resolvedAt, createdAt: interactionCreatedAt,
          sourceRunId: runId,
        },
        {
          id: previousInteractionId, companyId, issueId, kind: "ask_user_questions", status: "answered",
          createdByAgentId: agentId, title: "Earlier question", payload: { version: 1, questions: [] },
          resolvedByUserId: "board-user", resolvedAt: new Date(resolvedAt.getTime() - 60_000),
          createdAt: new Date(interactionCreatedAt.getTime() - 300_000),
        },
      ]);
    });
    await db.update(issues).set({ lastStatusDecisionId: decisionId }).where(eq(issues.id, issueId));
    return {
      companyId, agentId, issueId, runId, interactionId, previousInteractionId, decisionId,
      context: (id = interactionId) => ({ issueId, mutation: "interaction", interactionId: id, interactionStatus: "answered" }),
    };
  }

  async function insertPendingQuestion(f: { companyId: string; issueId: string; agentId: string; runId: string }, input: {
    runId?: string;
    id?: string;
    createdAt?: Date;
  } = {}) {
    const id = input.id ?? randomUUID();
    await db.insert(issueThreadInteractions).values({
      id, companyId: f.companyId, issueId: f.issueId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", createdByAgentId: f.agentId, sourceRunId: input.runId ?? f.runId,
      title: "Pending question", payload: { version: 1, questions: [] },
      createdAt: input.createdAt ?? new Date("2026-12-24T09:00:00.000Z"),
    });
    return id;
  }

  async function helperCall(f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, unknown> = {}) {
    return questionsAwaitedByAgentBlock(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, runId: f.runId,
      reasonCode: "current_track_blocker_waiting", toStatus: "blocked", unblockOwner: "board",
      blockerOwnerKind: "board", ...overrides,
    });
  }

  it("accepts the actual GOL-71 legacy shape for the exact answered question and authoritative status version", async () => {
    const f = await fixture({ mode: "legacy" });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toEqual({ lastStatusDecisionId: f.decisionId, statusVersion: 10 });
  });

  it("accepts the structured GOL-71 continuation proof with exact provenance and descriptor snapshot", async () => {
    const f = await fixture({ mode: "structured" });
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

  it("rejects the same UUID mentioned in a free-text non-wait action", async () => {
    const f = await fixture({
      mode: "legacy",
      descriptor: {
        owner: { agentId: GOL71_AGENT_ID },
        action: `не ждать interaction ${GOL71_INTERACTION_ID}; ждать внешнюю зависимость`,
      },
    });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects a descriptor that names a different question", async () => {
    const f = await fixture({
      mode: "legacy",
      descriptor: {
        owner: { agentId: GOL71_AGENT_ID },
        action: "Wait for a different interaction 4ec7e3fc-15a9-470f-a308-b3a2f1af0db0",
      },
    });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects manual_block even with the same agent-owned descriptor", async () => {
    const f = await fixture({
      mode: "legacy",
      reasonCode: "manual_block",
      decisionJson: { statusAction: "blocked", priorStatusVersion: 9, projectedStatusVersion: 10 },
    });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects a prior manual block later preserved with an unrelated descriptor", async () => {
    const f = await fixture({
      mode: "legacy",
      descriptor: { owner: { agentId: GOL71_AGENT_ID }, action: "Manual pause; wait for the external dependency" },
    });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects multiple structured awaited interaction ids", async () => {
    const f = await fixture({ mode: "structured" });
    const [decision] = await db.select().from(statusDecisions).where(eq(statusDecisions.id, f.decisionId));
    await db.update(statusDecisions).set({
      decisionJson: {
        ...(decision!.decisionJson as Record<string, unknown>),
        awaitingInteractionIds: [f.interactionId, f.previousInteractionId],
      },
    }).where(eq(statusDecisions.id, f.decisionId));
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("rejects a concurrent descriptor change without statusVersion increment", async () => {
    const f = await fixture({ mode: "structured" });
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toEqual({ lastStatusDecisionId: f.decisionId, statusVersion: 10 });
    await db.update(issues).set({
      unblockDescriptor: { owner: { agentId: f.agentId }, action: "Concurrent unrelated descriptor" },
    }).where(eq(issues.id, f.issueId));
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });

  it("keeps the atomic checkout CAS bound to the proven last decision and status version", async () => {
    const f = await fixture({ mode: "structured" });
    const state = await agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    });
    expect(state).toEqual({ lastStatusDecisionId: f.decisionId, statusVersion: 10 });
    await db.update(issues).set({ statusVersion: 11 }).where(eq(issues.id, f.issueId));
    const { issueService } = await import("./issues.js");
    await expect(issueService(db).checkout(f.issueId, f.agentId, ["blocked"], f.runId, {
      blockedState: state!,
    })).rejects.toThrow(/Issue checkout conflict/);
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  }, 120_000);

  it("requires the native blocker to explicitly name a sole pending question from its own run", async () => {
    const f = await fixture({ mode: "structured" });
    const current = await insertPendingQuestion(f);
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: otherRunId, companyId: f.companyId, agentId: f.agentId, status: "succeeded", runtimeMode: "legacy",
      contextSnapshot: { issueId: f.issueId },
    });
    const olderRunQuestion = await insertPendingQuestion(f, { runId: otherRunId });
    await expect(helperCall(f)).resolves.toEqual([]);
    await expect(helperCall(f, { awaitingInteractionIds: [current] })).resolves.toEqual([current]);
    await expect(helperCall(f, { awaitingInteractionIds: [olderRunQuestion] })).resolves.toEqual([]);
    await expect(helperCall(f, { runId: otherRunId, awaitingInteractionIds: [olderRunQuestion] })).resolves.toEqual([olderRunQuestion]);
    await insertPendingQuestion(f);
    await expect(helperCall(f, { awaitingInteractionIds: [current] })).resolves.toEqual([]);
  });

  it("does not infer an unrelated pending question as the blocker or let replying to it check out", async () => {
    const blockerDescriptor = { owner: "board", action: "Wait for the external dependency decision." };
    const f = await fixture({
      mode: "structured",
      descriptor: blockerDescriptor,
      decisionJson: {
        statusAction: "blocked",
        priorStatusVersion: 9,
        projectedStatusVersion: 10,
        unblockDescriptor: blockerDescriptor,
      },
    });
    // Sole same-run pending question Q at block time; the persistent decision
    // went to blocker B without naming Q.
    const pendingQuestionId = await insertPendingQuestion(f, {
      createdAt: new Date(CREATED_AT.getTime() + 1_000),
    });
    await expect(helperCall(f)).resolves.toEqual([]);
    await db.update(issueThreadInteractions).set({
      status: "answered",
      resolvedByUserId: "board-user",
      resolvedAt: new Date(BLOCKED_AT.getTime() + 60_000),
    }).where(eq(issueThreadInteractions.id, pendingQuestionId));
    const replyContext = {
      issueId: f.issueId,
      mutation: "interaction",
      interactionId: pendingQuestionId,
      interactionStatus: "answered",
    };
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: replyContext,
    })).resolves.toBeNull();
    const { issueService } = await import("./issues.js");
    await expect(issueService(db).checkout(
      f.issueId, f.agentId, ["todo", "in_progress", "in_review"], randomUUID(),
    )).rejects.toThrow(/Issue checkout conflict/);
  });

  it("rejects a stale status version even when the descriptor and interaction still match", async () => {
    const f = await fixture();
    await db.update(issues).set({ statusVersion: 11 }).where(eq(issues.id, f.issueId));
    await expect(agentBlockingQuestionState(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, context: f.context(),
    })).resolves.toBeNull();
  });
});
