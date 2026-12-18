/**
 * Question flows and first-DM bookkeeping against a real Postgres: the new
 * migration, JSON columns, conditional updates and case-insensitive matching
 * are exactly what mocks cannot check. Skipped without a database:
 *
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres \
 *     npx vitest run __tests__/flows.db.test.ts
 *
 * Builds the schema from prisma/migrations in a throwaway Postgres schema and
 * drops it afterwards. Instagram is never called: fetch is stubbed.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = path.join(__dirname, "..", "prisma", "migrations");

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/auth", () => ({
  getCurrentWorkspaceId: async () => "ws_flow",
}));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: async () => ({
    userId: "user_flow",
    workspaceId: "ws_flow",
    role: "OWNER",
  }),
}));

import { GET, PATCH, POST } from "../app/api/automations/route";
import {
  beginFlowSession,
  handleFlowReply,
  type FlowAutomation,
} from "../lib/flows/engine";
import { claimContact, claimFollowWelcome } from "../lib/flows/first-dm";
import { runCleanup } from "../lib/ops/cleanup";
import type { InstagramContext } from "../lib/instagram/provider";

const schema = `flows_${randomBytes(4).toString("hex")}`;
let sql: Client;
const sent: { url: string; body: Record<string, unknown> }[] = [];

const context: InstagramContext = {
  provider: "META",
  accessToken: "token",
  instagramId: "ig_flow",
  unifiedLogin: false,
};

const steps = [
  { text: "Koji su tvoji simptomi?", options: ["Nesanica", "Lupanje srca"] },
  { text: "Napiši malo detaljnije", options: [] },
];

function migrationDirs() {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

async function json(response: Response) {
  return (await response.json()) as { success: boolean; data: Record<string, unknown>; error?: string };
}

describe.skipIf(!DATABASE_URL)("question flows on a real Postgres", () => {
  let automation: FlowAutomation;

  beforeAll(async () => {
    sql = new Client({ connectionString: DATABASE_URL });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    for (const dir of migrationDirs())
      await sql.query(readFileSync(path.join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8"));
    await sql.query(`
      INSERT INTO "User" ("id", "email", "updatedAt") VALUES ('user_flow', 'flow@test.dev', now());
      INSERT INTO "Workspace" ("id", "name", "ownerId", "updatedAt") VALUES ('ws_flow', 'Flow', 'user_flow', now());
      INSERT INTO "InstagramAccount" ("id", "workspaceId", "instagramId", "username", "accessToken", "updatedAt")
        VALUES ('acct_flow', 'ws_flow', 'ig_flow', 'demoshop', 'token', now());
    `);
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }, { schema }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ recipient_id: "user_1", message_id: "mid" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await state.db?.$disconnect();
    if (sql) {
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    }
  });

  beforeEach(() => {
    sent.length = 0;
  });

  it("creates a first-DM flow campaign and reads it back", async () => {
    const created = await json(
      await POST(
        new NextRequest("http://localhost/api/automations", {
          method: "POST",
          body: JSON.stringify({
            name: "Prva poruka",
            instagramAccountId: "acct_flow",
            firstDmTrigger: true,
            // Comment-side fields must be dropped for a first-DM campaign.
            matchAnyPost: true,
            keywords: ["x"],
            requireFollow: true,
            dmMessage: steps[0].text,
            flowEnabled: true,
            flowSteps: steps,
            flowDoneMessage: "  Hvala!  ",
          }),
        })
      )
    );
    expect(created.success).toBe(true);
    const row = await state.db.automation.findUniqueOrThrow({ where: { id: String(created.data.id) } });
    expect(row).toMatchObject({
      firstDmTrigger: true,
      flowEnabled: true,
      flowDoneMessage: "Hvala!",
      matchAnyPost: false,
      keywords: [],
      requireFollow: false,
      postId: null,
    });
    expect(row.flowSteps).toEqual(steps);

    const list = await json(await GET(new NextRequest("http://localhost/api/automations")));
    expect((list.data as unknown as { id: string; flowSteps: unknown }[]).find((a) => a.id === row.id)?.flowSteps).toEqual(steps);

    automation = { ...row, instagramAccount: { instagramId: "ig_flow" } };
  });

  it("refuses a flow with no questions", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/automations", {
        method: "POST",
        body: JSON.stringify({
          instagramAccountId: "acct_flow",
          name: "Empty",
          matchAnyPost: true,
          matchAnyWord: true,
          dmMessage: "x",
          flowEnabled: true,
          flowSteps: [],
        }),
      })
    );
    expect(response.status).toBe(400);
  });

  it("walks a person through the flow once, whatever is tapped twice", async () => {
    await beginFlowSession(automation, "user_1");

    expect(
      await handleFlowReply({
        context,
        automation,
        userId: "user_1",
        answer: { kind: "option", step: 0, option: 1 },
        commenterName: "ana",
      })
    ).toBe("advanced");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("/ig_flow/messages");
    expect(sent[0].body).toEqual({
      recipient: { id: "user_1" },
      // No answers to offer: a plain message, waiting for a typed answer.
      message: { text: "Napiši malo detaljnije" },
    });

    // The same chip tapped again: already answered, nothing sent.
    expect(
      await handleFlowReply({
        context,
        automation,
        userId: "user_1",
        answer: { kind: "option", step: 0, option: 0 },
        commenterName: "ana",
      })
    ).toBe("stale");
    expect(sent).toHaveLength(1);

    // Make the typed answer arrive well after the question.
    await sql.query(
      `UPDATE "FlowSession" SET "updatedAt" = now() - interval '1 minute' WHERE "userId" = 'user_1'`
    );
    expect(
      await handleFlowReply({
        context,
        automation,
        userId: "user_1",
        answer: { kind: "text", text: "Ne spavam već mesec dana" },
        commenterName: "ana",
      })
    ).toBe("completed");
    expect(sent[1].body).toEqual({
      recipient: { id: "user_1" },
      message: { text: "Hvala!" },
    });

    const session = await state.db.flowSession.findUniqueOrThrow({
      where: { automationId_userId: { automationId: automation.id, userId: "user_1" } },
    });
    expect(session.status).toBe("COMPLETED");
    expect(session.currentStep).toBe(2);
    expect(session.answers).toMatchObject([
      { step: 0, answer: "Lupanje srca" },
      { step: 1, answer: "Ne spavam već mesec dana" },
    ]);
    const log = await state.db.dmLog.findFirstOrThrow({
      where: { automationId: automation.id, commentId: { startsWith: "flowdone:" } },
    });
    expect(log.commentText).toContain("Lupanje srca");
    expect(log.status).toBe("FLOW_COMPLETED");

    // Finished: a late tap does nothing.
    expect(
      await handleFlowReply({
        context,
        automation,
        userId: "user_1",
        answer: { kind: "option", step: 1, option: 0 },
        commenterName: "ana",
      })
    ).toBe("no-session");
  });

  it("claims a contact only once", async () => {
    expect(await claimContact("acct_flow", "user_2", "FIRST_DM")).toBe(true);
    expect(await claimContact("acct_flow", "user_2", "FIRST_DM")).toBe(false);
  });

  it("links a follow-bot greeting by username, ignoring case, once", async () => {
    await sql.query(`
      INSERT INTO "FollowerWelcome" ("id", "instagramAccountId", "followerPk", "username", "status", "sentAt")
      VALUES ('fw_1', 'acct_flow', '123', 'Ana.Test', 'SENT', now());
    `);
    expect(
      await claimFollowWelcome({ instagramAccountId: "acct_flow", username: "ana.test", userId: "user_3" })
    ).toBe(true);
    expect(
      await claimFollowWelcome({ instagramAccountId: "acct_flow", username: "ana.test", userId: "user_4" })
    ).toBe(false);
    const row = await state.db.followerWelcome.findUniqueOrThrow({ where: { id: "fw_1" } });
    expect(row.linkedUserId).toBe("user_3");
  });

  it("cleans up only rows past their keep time", async () => {
    await sql.query(`
      INSERT INTO "WebhookEvent" ("id", "payload", "createdAt") VALUES
        ('we_old', '{}', now() - interval '100 days'), ('we_new', '{}', now() - interval '10 days');
      INSERT INTO "PostbackDelivery" ("id", "createdAt") VALUES
        ('pd_old', now() - interval '40 days'), ('pd_new', now());
      INSERT INTO "FlowSession" ("id", "workspaceId", "automationId", "instagramAccountId", "userId", "updatedAt") VALUES
        ('fs_old', 'ws_flow', '${automation.id}', 'acct_flow', 'old_user', now() - interval '40 days');
    `);
    const removed = await runCleanup();
    expect(removed).toMatchObject({ webhookEvents: 1, postbackDeliveries: 1, flowSessions: 1 });
    const { rows } = await sql.query(
      `SELECT id FROM "WebhookEvent" UNION ALL SELECT id FROM "PostbackDelivery" UNION ALL SELECT id FROM "FlowSession" WHERE "userId" = 'old_user'`
    );
    expect(rows.map((r) => r.id).sort()).toEqual(["pd_new", "we_new"]);
    // Logs, contacts and greetings are kept.
    expect(await state.db.dmLog.count()).toBeGreaterThan(0);
    expect(await state.db.dmContact.count()).toBeGreaterThan(0);
  });

  it("clears the questions when the flow is switched off", async () => {
    const updated = await json(
      await PATCH(
        new NextRequest(`http://localhost/api/automations?id=${automation.id}`, {
          method: "PATCH",
          body: JSON.stringify({ flowEnabled: false }),
        })
      )
    );
    expect(updated.success).toBe(true);
    const row = await state.db.automation.findUniqueOrThrow({ where: { id: automation.id } });
    expect(row.flowSteps).toEqual([]);
    expect(row.flowDoneMessage).toBeNull();
  });
});
