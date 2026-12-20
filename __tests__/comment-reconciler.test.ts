/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments, readMedia } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
  readMedia: vi.fn(async (): Promise<{ id: string; comments_count?: number }[]> => []),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
  getUserMedia: readMedia,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  reconcileComments,
} from "../lib/polling/comment-reconciler";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );
});

describe("reading only posts that changed", () => {
  const campaign = (id: string, postId: string) => ({
    id,
    name: id,
    workspaceId: "workspace",
    postId,
    matchAnyWord: true,
    keywords: [],
    publicReplyEnabled: false,
    instagramAccount: { id: "connection", instagramId: "owner", provider: "META", accessToken: "test" },
  });
  const comment = (id: string) => ({ id, text: "hi", from: { id: `reader-${id}` }, timestamp: new Date().toISOString() });
  // Every comment already got its DM.
  const allHandled = async (args: { where: { commentId: { in: string[] } } }) =>
    args.where.commentId.in.map((commentId) => ({ commentId, status: "SENT", attempts: 1 }));

  beforeEach(() => {
    queueAdd.mockReset();
    readComments.mockReset();
    readMedia.mockReset();
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.operationalEvent.create.mockResolvedValue({});
  });

  it("skips a post whose comment total has not moved, and reads it again when it does", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign("a", "post-idle")]);
    mockPrisma.dmLog.findMany.mockImplementation(allHandled);
    readComments.mockResolvedValue([comment("c1")]);
    readMedia.mockResolvedValue([{ id: "post-idle", comments_count: 1 }]);

    await reconcileComments();
    await reconcileComments();
    expect(readComments).toHaveBeenCalledTimes(1);

    readMedia.mockResolvedValue([{ id: "post-idle", comments_count: 2 }]);
    await reconcileComments();
    expect(readComments).toHaveBeenCalledTimes(2);
  });

  it("keeps reading a post that still has comments to answer", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign("a", "post-busy")]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    readComments.mockResolvedValue([comment("c1")]);
    readMedia.mockResolvedValue([{ id: "post-busy", comments_count: 1 }]);

    await reconcileComments();
    await reconcileComments();
    expect(readComments).toHaveBeenCalledTimes(2);
    expect(queueAdd).toHaveBeenCalledTimes(2);
  });

  it("reads the post list and a shared post once per sweep", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign("a", "post-shared"),
      campaign("b", "post-shared"),
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    readComments.mockResolvedValue([comment("c1")]);
    readMedia.mockResolvedValue([{ id: "post-shared", comments_count: 1 }]);

    await reconcileComments();
    expect(readMedia).toHaveBeenCalledTimes(1);
    expect(readComments).toHaveBeenCalledTimes(1);
    // Each campaign still handles the comment.
    expect(queueAdd).toHaveBeenCalledTimes(2);
  });
});

describe("comment polling finishes a DM it still owes under its own reply", () => {
  const ownerReply = { data: [{ id: "reply", from: { id: "owner" } }] };

  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign-owed",
        name: "Campaign",
        workspaceId: "workspace",
        postId: "post-owed",
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "replied",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
        replies: ownerReply,
      },
    ]);
  });

  it("resumes the DM when our public reply landed but the DM is still pending", async () => {
    mockPrisma.dmLog.findMany.mockResolvedValue([
      { commentId: "replied", status: "PENDING", attempts: 0, publicReplySentAt: new Date(), dmDeliveryUnconfirmed: false },
    ]);
    await reconcileComments();
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1].commentId).toBe("replied");
  });

  it.each([
    { label: "a person replied (no log)", logs: [] },
    { label: "the DM was sent", logs: [{ commentId: "replied", status: "SENT", attempts: 1, publicReplySentAt: new Date(), dmDeliveryUnconfirmed: false }] },
    { label: "no public reply of ours", logs: [{ commentId: "replied", status: "PENDING", attempts: 0, publicReplySentAt: null, dmDeliveryUnconfirmed: false }] },
    { label: "out of send attempts", logs: [{ commentId: "replied", status: "FAILED", attempts: 3, publicReplySentAt: new Date(), dmDeliveryUnconfirmed: false }] },
  ])("leaves an owner-replied comment alone when $label", async ({ logs }) => {
    mockPrisma.dmLog.findMany.mockResolvedValue(logs);
    await reconcileComments();
    expect(queueAdd).not.toHaveBeenCalled();
  });
});
