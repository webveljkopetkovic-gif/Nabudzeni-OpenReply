import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    zernioConnection: { findUnique: vi.fn() },
    postbackDelivery: { create: vi.fn(), delete: vi.fn() },
    automation: { findMany: vi.fn(), findFirst: vi.fn() },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    instagramAccount: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
    flowSession: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
    dmContact: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    followerWelcome: { findFirst: vi.fn(), updateMany: vi.fn() },
  },
  sendPrivateReply: vi.fn(),
  sendPrivateReplyWithButton: vi.fn(),
  sendPrivateReplyWithPostbackButtons: vi.fn(),
  sendDirectMessage: vi.fn(),
  sendDirectMessageWithQuickReplies: vi.fn(),
  sendDirectMessageWithLinkButton: vi.fn(),
  hasEarlierMessages: vi.fn(),
  getUserUsername: vi.fn(),
  sendCommentReply: vi.fn(),
  matchKeywords: vi.fn(),
  queueAdd: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: m.prisma }));

vi.mock("@/lib/meta/client", () => ({
  sendPrivateReply: m.sendPrivateReply,
  sendPrivateReplyWithButton: m.sendPrivateReplyWithButton,
  sendPrivateReplyWithPostbackButtons: m.sendPrivateReplyWithPostbackButtons,
  sendPrivateReplyWithLinkButton: vi.fn(),
  sendDirectMessage: m.sendDirectMessage,
  sendDirectMessageWithQuickReplies: m.sendDirectMessageWithQuickReplies,
  sendDirectMessageWithLinkButton: m.sendDirectMessageWithLinkButton,
  sendDirectMessageWithButton: vi.fn(),
  hasEarlierMessages: m.hasEarlierMessages,
  getUserUsername: m.getUserUsername,
  getUserFollowStatus: vi.fn(),
  sendCommentReply: m.sendCommentReply,
  MetaApiError: class MetaApiError extends Error {
    code: number;
    subcode?: number;
    constructor(code: number, subcode: number | undefined, _t: string | undefined, message: string) {
      super(message);
      this.code = code;
      this.subcode = subcode;
      this.name = "MetaApiError";
    }
  },
  TokenExpiredError: class TokenExpiredError extends Error {},
  RateLimitError: class RateLimitError extends Error {},
}));

vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "token" }));
vi.mock("@/lib/utils/keyword-matcher", () => ({ matchKeywords: m.matchKeywords }));
vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: vi.fn(async () => ({ allowed: true, reserved: true })),
  releaseDMSlot: vi.fn(),
  pauseDMSends: vi.fn(),
  recordThreadRefusal: vi.fn(),
  recordDelivery: vi.fn(async () => {}),
  releaseHeldSlot: vi.fn(),
  ACCOUNT_BLOCK_PAUSE_MS: 1_800_000,
}));
vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: vi.fn(async () => ({ allowed: true, periodStart: new Date() })),
  releaseWorkspaceDMReservation: vi.fn(),
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("@/lib/queue/comment-delivery", () => ({
  claimCommentDelivery: vi.fn(async () => true),
  MAX_COMMENT_SEND_ATTEMPTS: 3,
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: m.queueAdd }),
  getRedisConnection: vi.fn(),
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
  MESSAGE_JOB_NAME: "process-message",
}));
vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    (global as Record<string, unknown>).__flowWorkerProcessor = processor;
    return { on: vi.fn(), close: vi.fn() };
  }
  return {
    Worker: MockWorker,
    UnrecoverableError: class UnrecoverableError extends Error {},
  };
});

import { MetaApiError } from "@/lib/meta/client";
import { createDMWorker } from "../lib/queue/dm-worker";
import {
  buildFlowAnswerPayload,
  buildStepReplies,
  isSessionLive,
  parseFlowPayload,
  parseFlowSteps,
  renderStepAsText,
} from "@/lib/flows/steps";
import { parseMessageEvents } from "@/lib/meta/webhook";

type Job = { name?: string; data: Record<string, unknown>; id: string; attemptsMade: number };

function processor(): (job: Job) => Promise<void> {
  createDMWorker();
  return (global as Record<string, unknown>).__flowWorkerProcessor as (job: Job) => Promise<void>;
}

const steps = [
  { text: "Koji su tvoji simptomi?", options: ["Nesanica", "Lupanje srca"] },
  { text: "Da li si probala nešto?", options: ["Da", "Ne"] },
  { text: "Napiši malo detaljnije", options: [] },
];

const account = {
  id: "acct_row",
  instagramId: "ig_1",
  username: "demo.shop",
  accessToken: "enc",
  provider: "META",
  metaLogin: "INSTAGRAM",
  workspaceId: "ws_1",
  zernioAccountId: null,
};

function flowCampaign(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_flow",
    name: "Anksioznost",
    workspaceId: "ws_1",
    instagramAccountId: "acct_row",
    postId: "media_1",
    keywords: ["anksioznost"],
    matchAnyPost: false,
    matchAnyWord: false,
    wholeWordMatch: true,
    dmTriggerEnabled: true,
    dmMessage: steps[0].text,
    openingDmEnabled: false,
    openingDmMessage: null,
    openingDmButtonLabel: null,
    linkButtonLabel: null,
    requireFollow: false,
    followUpEnabled: false,
    followUpMessage: null,
    followUpDelayMinutes: 0,
    publicReplyEnabled: false,
    publicReplyMessage: null,
    publicReplyMessages: [],
    isActive: true,
    flowEnabled: true,
    flowSteps: steps,
    flowDoneMessage: "Hvala, javljam ti se uskoro.",
    firstDmTrigger: false,
    instagramAccount: account,
    workspace: { id: "ws_1" },
    trackedLinks: [],
    ...overrides,
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess_1",
    automationId: "auto_flow",
    instagramAccountId: "acct_row",
    userId: "user_1",
    currentStep: 0,
    answers: [],
    status: "ACTIVE",
    startedAt: new Date(Date.now() - 60_000),
    updatedAt: new Date(Date.now() - 60_000),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.prisma.automation.findMany.mockResolvedValue([]);
  m.prisma.automation.findFirst.mockResolvedValue(null);
  m.prisma.dmLog.findUnique.mockResolvedValue(null);
  m.prisma.dmLog.findFirst.mockResolvedValue(null);
  m.prisma.dmLog.upsert.mockResolvedValue({});
  m.prisma.dmLog.update.mockResolvedValue({});
  m.prisma.instagramAccount.findUnique.mockResolvedValue({ id: "acct_row" });
  m.prisma.flowSession.findFirst.mockResolvedValue(null);
  m.prisma.flowSession.findUnique.mockResolvedValue(null);
  m.prisma.flowSession.upsert.mockResolvedValue(session());
  m.prisma.flowSession.updateMany.mockResolvedValue({ count: 1 });
  m.prisma.dmContact.findUnique.mockResolvedValue(null);
  m.prisma.dmContact.create.mockResolvedValue({});
  m.prisma.dmContact.deleteMany.mockResolvedValue({ count: 1 });
  m.prisma.followerWelcome.findFirst.mockResolvedValue(null);
  m.prisma.followerWelcome.updateMany.mockResolvedValue({ count: 1 });
  m.getUserUsername.mockResolvedValue("ana");
  m.matchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
  for (const send of [
    m.sendPrivateReply,
    m.sendPrivateReplyWithButton,
    m.sendPrivateReplyWithPostbackButtons,
    m.sendDirectMessage,
    m.sendDirectMessageWithQuickReplies,
    m.sendDirectMessageWithLinkButton,
  ])
    send.mockResolvedValue({ message_id: "mid", recipient_id: "user_1" });
});

describe("flow step helpers", () => {
  it("drops malformed steps and trims answers to Meta's limits", () => {
    expect(
      parseFlowSteps([
        { text: "  Q1 ", options: ["a", "", "  b ", "x".repeat(30)] },
        { text: "" },
        "junk",
        { text: "Q2" },
      ])
    ).toEqual([
      { text: "Q1", options: ["a", "b", "x".repeat(20)] },
      { text: "Q2", options: [] },
    ]);
    expect(parseFlowSteps(null)).toEqual([]);
  });

  it("round-trips payloads and rejects anything else", () => {
    expect(parseFlowPayload(buildFlowAnswerPayload("abc", 2, 1))).toEqual({
      kind: "answer",
      automationId: "abc",
      step: 2,
      option: 1,
    });
    expect(parseFlowPayload("flowstart:abc")).toEqual({ kind: "start", automationId: "abc" });
    for (const bad of ["reveal:abc", "flow:abc:x:1", "flow:abc:1", "flow:a:1:2:3", "", undefined])
      expect(parseFlowPayload(bad)).toBeNull();
  });

  it("builds replies and a typed fallback", () => {
    expect(buildStepReplies("abc", 0, steps[0])).toEqual([
      { title: "Nesanica", payload: "flow:abc:0:0" },
      { title: "Lupanje srca", payload: "flow:abc:0:1" },
    ]);
    expect(renderStepAsText(steps[0])).toBe("Koji su tvoji simptomi?\n\n• Nesanica\n• Lupanje srca");
    expect(renderStepAsText(steps[2])).toBe("Napiši malo detaljnije");
  });

  it("expires sessions after the messaging window", () => {
    const now = new Date();
    expect(isSessionLive({ status: "ACTIVE", updatedAt: new Date(now.getTime() - 1000) }, now)).toBe(true);
    expect(isSessionLive({ status: "ACTIVE", updatedAt: new Date(now.getTime() - 25 * 3600_000) }, now)).toBe(false);
    expect(isSessionLive({ status: "COMPLETED", updatedAt: now }, now)).toBe(false);
  });
});

describe("webhook parsing", () => {
  it("carries a tapped quick reply's payload", () => {
    const events = parseMessageEvents({
      object: "instagram",
      entry: [
        {
          id: "ig_1",
          time: 1,
          messaging: [
            {
              sender: { id: "user_1" },
              recipient: { id: "ig_1" },
              message: { mid: "m1", text: "Da", quick_reply: { payload: "flow:abc:1:0" } },
            },
          ],
        },
      ],
    });
    expect(events).toEqual([
      {
        instagramAccountId: "ig_1",
        messageId: "m1",
        messageText: "Da",
        senderId: "user_1",
        quickReplyPayload: "flow:abc:1:0",
      },
    ]);
  });
});

describe("flows from comments", () => {
  const commentJob: Job = {
    data: {
      instagramAccountId: "ig_1",
      commentId: "c1",
      commentText: "anksioznost",
      commenterId: "user_1",
      commenterName: "ana",
      mediaId: "media_1",
    },
    id: "job_c1",
    attemptsMade: 0,
  };

  it("sends the first question as a private reply with answer buttons", async () => {
    m.prisma.automation.findMany.mockResolvedValue([flowCampaign()]);
    m.matchKeywords.mockReturnValue({ matched: true, matchedKeyword: "anksioznost" });

    await processor()(commentJob);

    expect(m.sendPrivateReplyWithPostbackButtons).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "c1",
      "Koji su tvoji simptomi?",
      [
        { title: "Nesanica", payload: "flow:auto_flow:0:0" },
        { title: "Lupanje srca", payload: "flow:auto_flow:0:1" },
      ]
    );
    // The session exists before the question goes out, so even an instant
    // tap finds it.
    expect(m.prisma.flowSession.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      m.sendPrivateReplyWithPostbackButtons.mock.invocationCallOrder[0]
    );
    expect(m.sendPrivateReplyWithButton).not.toHaveBeenCalled();
  });

  it("cancels the session when Instagram refuses the first question", async () => {
    m.prisma.automation.findMany.mockResolvedValue([flowCampaign()]);
    m.matchKeywords.mockReturnValue({ matched: true, matchedKeyword: "anksioznost" });
    m.sendPrivateReplyWithPostbackButtons.mockRejectedValue(
      new (MetaApiError as unknown as new (...a: unknown[]) => Error)(100, undefined, undefined, "invalid for a private reply")
    );

    await expect(processor()(commentJob)).rejects.toThrow();

    expect(m.prisma.flowSession.updateMany).toHaveBeenCalledWith({
      where: { automationId: "auto_flow", userId: "user_1", currentStep: 0, status: "ACTIVE" },
      data: { status: "CANCELLED" },
    });
  });

  it("posts one public reply per comment, even when two campaigns match it", async () => {
    const withReply = { publicReplyEnabled: true, publicReplyMessages: ["Poslala sam ti poruku"] };
    m.prisma.automation.findMany.mockResolvedValue([
      flowCampaign({ id: "auto_a", ...withReply }),
      flowCampaign({ id: "auto_b", ...withReply, matchAnyPost: true }),
    ]);
    m.matchKeywords.mockReturnValue({ matched: true, matchedKeyword: "anksioznost" });
    m.sendCommentReply.mockResolvedValue({ id: "reply_1" });
    // Once the first campaign has replied, its log row shows it.
    m.prisma.dmLog.findFirst.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.publicReplySentAt && m.sendCommentReply.mock.calls.length > 0 ? { id: "log_a" } : null
    );

    await processor()(commentJob);

    expect(m.sendCommentReply).toHaveBeenCalledTimes(1);
  });

  it("starts from the opening DM's button when there is one", async () => {
    m.prisma.automation.findMany.mockResolvedValue([
      flowCampaign({
        openingDmEnabled: true,
        openingDmMessage: "Zdravo!",
        openingDmButtonLabel: "Počni",
      }),
    ]);
    m.matchKeywords.mockReturnValue({ matched: true, matchedKeyword: "anksioznost" });

    await processor()(commentJob);

    expect(m.sendPrivateReplyWithButton).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "c1",
      "Zdravo!",
      "Počni",
      "flowstart:auto_flow"
    );
    expect(m.prisma.flowSession.upsert).not.toHaveBeenCalled();
  });
});

describe("flow answers", () => {
  function postback(payload: string): Job {
    return {
      name: "process-postback",
      data: { instagramAccountId: "ig_1", userId: "user_1", payload, mid: "pb1" },
      id: "job_pb",
      attemptsMade: 0,
    };
  }

  it("records a tapped answer and asks the next question", async () => {
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());
    m.prisma.flowSession.findUnique.mockResolvedValue(session());

    await processor()(postback("flow:auto_flow:0:1"));

    const update = m.prisma.flowSession.updateMany.mock.calls[0][0];
    expect(update.where).toEqual({ id: "sess_1", currentStep: 0, status: "ACTIVE" });
    expect(update.data.currentStep).toBe(1);
    expect(update.data.answers[0]).toMatchObject({ step: 0, answer: "Lupanje srca" });
    expect(m.sendDirectMessageWithQuickReplies).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "user_1",
      "Da li si probala nešto?",
      [
        { title: "Da", payload: "flow:auto_flow:1:0" },
        { title: "Ne", payload: "flow:auto_flow:1:1" },
      ]
    );
  });

  it("ignores a tap on a question that was already answered", async () => {
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());
    m.prisma.flowSession.findUnique.mockResolvedValue(session({ currentStep: 2 }));

    await processor()(postback("flow:auto_flow:0:0"));

    expect(m.prisma.flowSession.updateMany).not.toHaveBeenCalled();
    expect(m.sendDirectMessageWithQuickReplies).not.toHaveBeenCalled();
  });

  it("sends nothing when another job moved the flow first", async () => {
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());
    m.prisma.flowSession.findUnique.mockResolvedValue(session());
    m.prisma.flowSession.updateMany.mockResolvedValue({ count: 0 });

    await processor()(postback("flow:auto_flow:0:0"));

    expect(m.sendDirectMessageWithQuickReplies).not.toHaveBeenCalled();
  });

  it("finishes on a typed last answer with the closing message and a log row", async () => {
    m.prisma.flowSession.findFirst.mockResolvedValue(
      session({ currentStep: 2, answers: [{ step: 0, question: "q", answer: "a", at: "" }] })
    );
    m.prisma.flowSession.findUnique.mockResolvedValue(
      session({ currentStep: 2, answers: [{ step: 0, question: "q", answer: "a", at: "" }] })
    );
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());

    await processor()({
      name: "process-message",
      data: {
        instagramAccountId: "ig_1",
        messageId: "m9",
        messageText: "Ne mogu da spavam već mesec dana",
        senderId: "user_1",
      },
      id: "job_m9",
      attemptsMade: 0,
    });

    const update = m.prisma.flowSession.updateMany.mock.calls[0][0];
    expect(update.data).toMatchObject({ currentStep: 3, status: "COMPLETED" });
    expect(m.sendDirectMessage).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "user_1",
      "Hvala, javljam ti se uskoro."
    );
    expect(m.prisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          commentId: expect.stringMatching(/^flowdone:sess_1:/),
          status: "FLOW_COMPLETED",
        }),
      })
    );
    // An answer inside a flow never reaches keyword campaigns.
    expect(m.prisma.automation.findMany).not.toHaveBeenCalled();
  });

  it("puts the flow back when Instagram refuses the next question", async () => {
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());
    m.prisma.flowSession.findUnique.mockResolvedValue(session());
    m.sendDirectMessageWithQuickReplies.mockRejectedValue(
      new (MetaApiError as unknown as new (...a: unknown[]) => Error)(100, undefined, undefined, "outside of allowed window")
    );

    await expect(processor()(postback("flow:auto_flow:0:0"))).rejects.toThrow();

    const revert = m.prisma.flowSession.updateMany.mock.calls[1][0];
    expect(revert.where).toEqual({ id: "sess_1", currentStep: 1 });
    expect(revert.data).toMatchObject({ currentStep: 0, status: "ACTIVE" });
  });

  it("adds a quick second message to the previous answer instead of moving on", async () => {
    const recent = session({
      currentStep: 1,
      answers: [{ step: 0, question: "q", answer: "Nesanica", at: "" }],
      updatedAt: new Date(Date.now() - 2_000),
    });
    m.prisma.flowSession.findFirst.mockResolvedValue(recent);
    m.prisma.flowSession.findUnique.mockResolvedValue(recent);
    m.prisma.automation.findFirst.mockResolvedValue(flowCampaign());

    await processor()({
      name: "process-message",
      data: { instagramAccountId: "ig_1", messageId: "m2", messageText: "i umor", senderId: "user_1" },
      id: "job_m2",
      attemptsMade: 0,
    });

    const update = m.prisma.flowSession.updateMany.mock.calls[0][0];
    expect(update.data.currentStep).toBeUndefined();
    expect(update.data.answers[0].answer).toBe("Nesanica\ni umor");
    expect(m.sendDirectMessageWithQuickReplies).not.toHaveBeenCalled();
  });
});

describe("first DM", () => {
  const welcome = () =>
    flowCampaign({
      id: "auto_first",
      firstDmTrigger: true,
      flowEnabled: false,
      flowSteps: [],
      dmTriggerEnabled: false,
      dmMessage: "Zdravo! Kako mogu da pomognem?",
    });
  const messageJob: Job = {
    name: "process-message",
    data: { instagramAccountId: "ig_1", messageId: "m1", messageText: "Zdravo", senderId: "user_1" },
    id: "job_m1",
    attemptsMade: 0,
  };

  it("greets someone writing for the first time, once", async () => {
    m.prisma.automation.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.firstDmTrigger ? [welcome()] : []
    );
    m.hasEarlierMessages.mockResolvedValue(false);

    await processor()(messageJob);

    expect(m.prisma.dmContact.create).toHaveBeenCalledWith({
      data: { instagramAccountId: "acct_row", userId: "user_1", source: "FIRST_DM" },
    });
    expect(m.sendDirectMessage).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "user_1",
      "Zdravo! Kako mogu da pomognem?"
    );
  });

  it("skips people who wrote before", async () => {
    m.prisma.automation.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.firstDmTrigger ? [welcome()] : []
    );
    m.hasEarlierMessages.mockResolvedValue(true);

    await processor()(messageJob);

    expect(m.prisma.dmContact.create).toHaveBeenCalledWith({
      data: { instagramAccountId: "acct_row", userId: "user_1", source: "HISTORY" },
    });
    expect(m.sendDirectMessage).not.toHaveBeenCalled();
  });

  it("does not guess when Instagram will not say", async () => {
    m.prisma.automation.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.firstDmTrigger ? [welcome()] : []
    );
    m.hasEarlierMessages.mockResolvedValue(null);

    await processor()(messageJob);

    expect(m.sendDirectMessage).not.toHaveBeenCalled();
    expect(m.prisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ status: "SKIPPED_NO_MATCH" }) })
    );
  });

  it("lets a keyword campaign answer instead", async () => {
    m.prisma.automation.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.firstDmTrigger ? [welcome()] : [flowCampaign()]
    );
    m.matchKeywords.mockReturnValue({ matched: true, matchedKeyword: "anksioznost" });

    await processor()(messageJob);

    expect(m.hasEarlierMessages).not.toHaveBeenCalled();
    // The keyword campaign is a flow, so its first question goes out.
    expect(m.sendDirectMessageWithQuickReplies).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "user_1",
      "Koji su tvoji simptomi?",
      expect.any(Array)
    );
  });

  it("continues a follow-bot greeting: the reply answers the first question", async () => {
    m.prisma.automation.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.firstDmTrigger
        ? [flowCampaign({ id: "auto_first", firstDmTrigger: true, dmTriggerEnabled: false })]
        : []
    );
    m.prisma.followerWelcome.findFirst.mockResolvedValue({ id: "fw_1" });
    m.prisma.flowSession.findUnique.mockResolvedValue(session({ automationId: "auto_first", updatedAt: new Date() }));

    await processor()({ ...messageJob, data: { ...messageJob.data, messageText: "Nesanica" } });

    expect(m.prisma.followerWelcome.updateMany).toHaveBeenCalledWith({
      where: { id: "fw_1", linkedAt: null },
      data: expect.objectContaining({ linkedUserId: "user_1" }),
    });
    expect(m.hasEarlierMessages).not.toHaveBeenCalled();
    expect(m.sendDirectMessageWithQuickReplies).toHaveBeenCalledWith(
      expect.anything(),
      "ig_1",
      "user_1",
      "Da li si probala nešto?",
      expect.any(Array)
    );
  });
});
