/**
 * Question flow runtime, used by the DM worker.
 *
 * State lives in FlowSession, one row per person per campaign. Every advance
 * is a conditional update on the step the session is at, so a repeated tap, a
 * redelivered webhook or two quick taps can never move a flow twice or send a
 * question twice: the loser of the race finds the step already moved and does
 * nothing.
 */

import { prisma } from "@/lib/db/client";
import {
  classifySendError,
  isConfirmedSendRejection,
} from "@/lib/instagram/delivery-errors";
import {
  sendDirectMessage,
  sendDirectMessageWithQuickReplies,
  type InstagramContext,
} from "@/lib/instagram/provider";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import {
  buildStepReplies,
  isSessionLive,
  parseFlowAnswers,
  parseFlowSteps,
  summarizeAnswers,
  type FlowAnswer,
} from "./steps";
import type { FlowSession, Prisma } from "@/app/generated/prisma/client";

// A typed message this soon after the flow moved is read as the rest of the
// previous answer (people often send two short messages), not as the answer
// to the next question.
export const FLOW_TEXT_MERGE_WINDOW_MS = 8_000;

export interface FlowAutomation {
  id: string;
  name: string;
  workspaceId: string;
  /** InstagramAccount.id (the connection row), not the Instagram id. */
  instagramAccountId: string;
  flowSteps: unknown;
  flowDoneMessage: string | null;
  instagramAccount: { instagramId: string };
}

export type FlowAnswerInput =
  | { kind: "option"; step: number; option: number }
  | { kind: "text"; text: string };

export type FlowReplyOutcome =
  | "advanced"
  | "completed"
  | "merged"
  | "stale"
  | "no-session"
  | "raced";

/** The person's live flow on this account, if any. */
export async function findLiveFlowSession(
  instagramAccountId: string,
  userId: string,
  now: Date = new Date()
): Promise<FlowSession | null> {
  const session = await prisma.flowSession.findFirst({
    where: { instagramAccountId, userId, status: "ACTIVE" },
    orderBy: { updatedAt: "desc" },
  });
  return session && isSessionLive(session, now) ? session : null;
}

/**
 * Start (or restart) a person's flow at the first question, without sending
 * anything. Starting again wipes the earlier answers for this campaign.
 */
export async function beginFlowSession(
  automation: FlowAutomation,
  userId: string
): Promise<FlowSession> {
  return prisma.flowSession.upsert({
    where: {
      automationId_userId: { automationId: automation.id, userId },
    },
    create: {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      userId,
      currentStep: 0,
      answers: [],
      status: "ACTIVE",
    },
    update: {
      currentStep: 0,
      answers: [],
      status: "ACTIVE",
      startedAt: new Date(),
      completedAt: null,
    },
  });
}

/** Send one question as a DM, with its answers as quick reply chips. */
export async function sendFlowStep({
  context,
  automation,
  userId,
  stepIndex,
  commenterName,
}: {
  context: InstagramContext;
  automation: FlowAutomation;
  userId: string;
  stepIndex: number;
  commenterName: string | null;
}): Promise<void> {
  const step = parseFlowSteps(automation.flowSteps)[stepIndex];
  if (!step) return;
  await sendDirectMessageWithQuickReplies({
    context,
    instagramAccountId: automation.instagramAccount.instagramId,
    userId,
    text: renderMessageWithoutLink({ message: step.text, commenterName }),
    replies: buildStepReplies(automation.id, stepIndex, step),
  });
}

/**
 * Start the flow in an open conversation (a DM, an opening-DM button tap, a
 * first message) and ask the first question. Returns false when the campaign
 * has no usable steps.
 */
export async function startFlowByDirectMessage({
  context,
  automation,
  userId,
  commenterName,
}: {
  context: InstagramContext;
  automation: FlowAutomation;
  userId: string;
  commenterName: string | null;
}): Promise<boolean> {
  if (parseFlowSteps(automation.flowSteps).length === 0) return false;
  const session = await beginFlowSession(automation, userId);
  try {
    await sendFlowStep({ context, automation, userId, stepIndex: 0, commenterName });
  } catch (error) {
    // Nothing reached them: leave no live session behind, or their next
    // message would be taken as an answer to a question they never saw.
    if (isConfirmedSendRejection(error)) {
      await prisma.flowSession
        .updateMany({
          where: { id: session.id, currentStep: 0, status: "ACTIVE" },
          data: { status: "CANCELLED" },
        })
        .catch(() => {});
      throw error;
    }
    throw classifySendError(error);
  }
  return true;
}

/**
 * Take one answer (a tap or a typed message), record it, and send the next
 * question, or the closing message when that was the last one.
 */
export async function handleFlowReply({
  context,
  automation,
  userId,
  answer,
  commenterName,
  now = new Date(),
}: {
  context: InstagramContext;
  automation: FlowAutomation;
  userId: string;
  answer: FlowAnswerInput;
  commenterName: string | null;
  now?: Date;
}): Promise<FlowReplyOutcome> {
  const steps = parseFlowSteps(automation.flowSteps);
  if (steps.length === 0) return "no-session";

  let session = await prisma.flowSession.findUnique({
    where: { automationId_userId: { automationId: automation.id, userId } },
  });
  if (!session || !isSessionLive(session, now)) {
    // A tap on the first question can arrive before the session written after
    // a comment's private reply, or long after it expired. Either way the
    // question was in front of them, so start the flow from it.
    if (answer.kind === "option" && answer.step === 0) {
      session = await beginFlowSession(automation, userId);
    } else {
      return "no-session";
    }
  }

  const current = session.currentStep;
  if (current >= steps.length) return "stale";
  const answers = parseFlowAnswers(session.answers);

  let answerText: string;
  if (answer.kind === "option") {
    // A tap on an older question's chip (scrolled up, or double-tapped).
    if (answer.step !== current) return "stale";
    const chosen = steps[current].options[answer.option];
    if (!chosen) return "stale";
    answerText = chosen;
  } else {
    answerText = answer.text.trim().slice(0, 1000);
    if (!answerText) return "stale";
    const last = answers[answers.length - 1];
    if (
      last &&
      now.getTime() - session.updatedAt.getTime() < FLOW_TEXT_MERGE_WINDOW_MS
    ) {
      const merged = answers.slice(0, -1).concat({
        ...last,
        answer: `${last.answer}\n${answerText}`.slice(0, 2000),
      });
      await prisma.flowSession.updateMany({
        where: { id: session.id, currentStep: current, status: "ACTIVE" },
        data: { answers: merged as unknown as Prisma.InputJsonValue },
      });
      return "merged";
    }
  }

  const nextStep = current + 1;
  const done = nextStep >= steps.length;
  const record: FlowAnswer = {
    step: current,
    question: steps[current].text,
    answer: answerText,
    at: now.toISOString(),
  };
  const nextAnswers = [...answers, record];

  const moved = await prisma.flowSession.updateMany({
    where: { id: session.id, currentStep: current, status: "ACTIVE" },
    data: {
      currentStep: nextStep,
      answers: nextAnswers as unknown as Prisma.InputJsonValue,
      ...(done ? { status: "COMPLETED", completedAt: now } : {}),
    },
  });
  if (moved.count === 0) return "raced";

  try {
    if (!done) {
      await sendFlowStep({
        context,
        automation,
        userId,
        stepIndex: nextStep,
        commenterName,
      });
    } else if (automation.flowDoneMessage?.trim()) {
      await sendDirectMessage({
        context,
        instagramAccountId: automation.instagramAccount.instagramId,
        userId,
        message: renderMessageWithoutLink({
          message: automation.flowDoneMessage,
          commenterName,
        }),
      });
    }
  } catch (error) {
    // Nothing was delivered: put the flow back so the retry asks again.
    if (isConfirmedSendRejection(error)) {
      await prisma.flowSession
        .updateMany({
          where: { id: session.id, currentStep: nextStep },
          data: {
            currentStep: current,
            answers: answers as unknown as Prisma.InputJsonValue,
            status: "ACTIVE",
            completedAt: null,
          },
        })
        .catch(() => {});
      throw error;
    }
    throw classifySendError(error);
  }

  if (done) {
    await recordFlowCompleted({
      automation,
      session,
      userId,
      commenterName,
      answers: nextAnswers,
    }).catch((error) =>
      console.error("[Flows] Failed to log a completed flow:", error)
    );
    return "completed";
  }
  return "advanced";
}

/**
 * One log row per finished flow, carrying the answers, so the team can read
 * them in Logs next to the DMs.
 */
async function recordFlowCompleted({
  automation,
  session,
  userId,
  commenterName,
  answers,
}: {
  automation: FlowAutomation;
  session: FlowSession;
  userId: string;
  commenterName: string | null;
  answers: FlowAnswer[];
}) {
  const commentId = `flowdone:${session.id}:${session.startedAt.getTime()}`;
  await prisma.dmLog.upsert({
    where: {
      automationId_commentId: { automationId: automation.id, commentId },
    },
    create: {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: userId,
      commenterName,
      commentText: summarizeAnswers(answers) || "(flow completed)",
      commentId,
      // Not SENT: the questions were already counted as sent DMs.
      status: "FLOW_COMPLETED",
      dmSentAt: new Date(),
    },
    update: {},
  });
}
