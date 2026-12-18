import { prisma } from "@/lib/db/client";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes rows kept only for debugging or short-lived state, so the database
 * does not grow forever (the free Neon plan has 0.5 GB). DM logs, contacts
 * and follower greetings stay: they are the record and the once-only guard.
 */
export async function runCleanup(now: Date = new Date()) {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const [webhookEvents, operationalEvents, postbackDeliveries, flowSessions] =
    await Promise.all([
      // 90 days: the comment sweep reads ad ids from webhooks that recent.
      prisma.webhookEvent.deleteMany({ where: { createdAt: { lt: before(90) } } }),
      prisma.operationalEvent.deleteMany({ where: { createdAt: { lt: before(90) } } }),
      // Meta redelivers a tap within hours, so month-old claims guard nothing.
      prisma.postbackDelivery.deleteMany({ where: { createdAt: { lt: before(30) } } }),
      // Flow answers can hold health details; the finished flow's log row keeps
      // what the team needs, so the working copy goes after a month.
      prisma.flowSession.deleteMany({ where: { updatedAt: { lt: before(30) } } }),
    ]);
  return {
    webhookEvents: webhookEvents.count,
    operationalEvents: operationalEvents.count,
    postbackDeliveries: postbackDeliveries.count,
    flowSessions: flowSessions.count,
  };
}
