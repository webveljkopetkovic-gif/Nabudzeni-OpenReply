/**
 * Telling a first DM from a returning person, for first-DM campaigns.
 *
 * Three sources, in order: our own DmContact rows; a follower already greeted
 * by the follow-welcome bot (FollowerWelcome, matched by username because that
 * bot sees Instagram user ids, not IGSIDs); and the conversation itself, which
 * catches everyone who wrote before OpenReply was connected (for example while
 * ManyChat ran the account).
 */

import { prisma } from "@/lib/db/client";
import {
  hasEarlierMessages,
  type InstagramContext,
} from "@/lib/instagram/provider";

// A follow-welcome greeting is linked to a reply only within this window.
export const FOLLOW_WELCOME_LINK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type ContactSource = "FIRST_DM" | "HISTORY" | "FOLLOW_BOT";

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export async function isKnownContact(
  instagramAccountId: string,
  userId: string
): Promise<boolean> {
  const row = await prisma.dmContact.findUnique({
    where: { instagramAccountId_userId: { instagramAccountId, userId } },
    select: { id: true },
  });
  return Boolean(row);
}

/**
 * Record a contact. Returns true when this call created it, false when it
 * already existed, so it doubles as a claim: of two first messages handled at
 * once, only one gets to send the welcome.
 */
export async function claimContact(
  instagramAccountId: string,
  userId: string,
  source: ContactSource
): Promise<boolean> {
  try {
    await prisma.dmContact.create({
      data: { instagramAccountId, userId, source },
    });
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

export async function releaseContact(
  instagramAccountId: string,
  userId: string
): Promise<void> {
  await prisma.dmContact
    .deleteMany({ where: { instagramAccountId, userId } })
    .catch(() => {});
}

/**
 * "new" when the person never wrote before this message, "known" when they
 * did, "unknown" when Instagram would not say. A Zernio connection cannot be
 * asked, so there our own records decide.
 */
export async function classifyFirstContact({
  context,
  instagramId,
  accountUsername,
  userId,
}: {
  context: InstagramContext;
  instagramId: string;
  accountUsername: string;
  userId: string;
}): Promise<"new" | "known" | "unknown"> {
  const earlier = await hasEarlierMessages({
    context,
    instagramAccountId: instagramId,
    accountUsername,
    userId,
  });
  if (earlier === null) return context.provider === "META" ? "unknown" : "new";
  return earlier ? "known" : "new";
}

export async function hasPendingFollowWelcomes(
  instagramAccountId: string,
  now: Date = new Date()
): Promise<boolean> {
  const row = await prisma.followerWelcome.findFirst({
    where: {
      instagramAccountId,
      status: "SENT",
      linkedAt: null,
      sentAt: { gte: new Date(now.getTime() - FOLLOW_WELCOME_LINK_WINDOW_MS) },
    },
    select: { id: true },
  });
  return Boolean(row);
}

/**
 * Link a reply to the greeting the follow-welcome bot sent this username.
 * Returns true when a greeting was found and claimed by this call.
 */
export async function claimFollowWelcome({
  instagramAccountId,
  username,
  userId,
  now = new Date(),
}: {
  instagramAccountId: string;
  username: string;
  userId: string;
  now?: Date;
}): Promise<boolean> {
  const row = await prisma.followerWelcome.findFirst({
    where: {
      instagramAccountId,
      status: "SENT",
      linkedAt: null,
      username: { equals: username, mode: "insensitive" },
      sentAt: { gte: new Date(now.getTime() - FOLLOW_WELCOME_LINK_WINDOW_MS) },
    },
    orderBy: { sentAt: "desc" },
    select: { id: true },
  });
  if (!row) return false;
  const claimed = await prisma.followerWelcome.updateMany({
    where: { id: row.id, linkedAt: null },
    data: { linkedAt: now, linkedUserId: userId },
  });
  return claimed.count === 1;
}
