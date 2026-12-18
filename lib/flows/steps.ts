/**
 * Question flows: pure helpers shared by the API, the builder and the worker.
 *
 * A flow is a short series of steps. Each step is a question plus up to
 * MAX_FLOW_OPTIONS answers the person can tap. A step with no options waits
 * for a typed answer. Typing instead of tapping always counts as an answer, so
 * nobody gets stuck. After the last step the flow ends and a person takes over
 * in the inbox.
 */

export interface FlowStep {
  text: string;
  options: string[];
}

export interface FlowAnswer {
  step: number;
  question: string;
  answer: string;
  at: string;
}

export const MAX_FLOW_STEPS = 10;
export const MAX_FLOW_OPTIONS = 10;
// Meta caps quick reply and button titles at 20 characters.
export const MAX_OPTION_LENGTH = 20;
// A button template (the only rich message a private reply can carry) holds at
// most 3 buttons.
export const MAX_PRIVATE_REPLY_BUTTONS = 3;
// Instagram's standard messaging window. A session older than this can no
// longer be messaged, so a late answer starts over instead of continuing.
export const FLOW_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Read stored or submitted steps defensively: anything malformed is dropped
 * rather than thrown, so a bad row never breaks the worker.
 */
export function parseFlowSteps(value: unknown): FlowStep[] {
  if (!Array.isArray(value)) return [];
  const steps: FlowStep[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const text =
      typeof (raw as { text?: unknown }).text === "string"
        ? (raw as { text: string }).text.trim()
        : "";
    if (!text) continue;
    const rawOptions = (raw as { options?: unknown }).options;
    const options = Array.isArray(rawOptions)
      ? rawOptions
          .filter((o): o is string => typeof o === "string")
          .map((o) => o.trim().slice(0, MAX_OPTION_LENGTH))
          .filter(Boolean)
          .slice(0, MAX_FLOW_OPTIONS)
      : [];
    steps.push({ text: text.slice(0, 1000), options });
    if (steps.length === MAX_FLOW_STEPS) break;
  }
  return steps;
}

export function parseFlowAnswers(value: unknown): FlowAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (a): a is FlowAnswer =>
      Boolean(a) &&
      typeof a === "object" &&
      typeof (a as FlowAnswer).step === "number" &&
      typeof (a as FlowAnswer).answer === "string"
  );
}

// Payloads. Automation ids are cuids, which contain no colon.
//   flowstart:<automationId>          opening DM button: send step 0
//   flow:<automationId>:<step>:<opt>  an answer button / quick reply

export function buildFlowStartPayload(automationId: string): string {
  return `flowstart:${automationId}`;
}

export function buildFlowAnswerPayload(
  automationId: string,
  step: number,
  option: number
): string {
  return `flow:${automationId}:${step}:${option}`;
}

export type ParsedFlowPayload =
  | { kind: "start"; automationId: string }
  | { kind: "answer"; automationId: string; step: number; option: number };

export function parseFlowPayload(
  payload: string | null | undefined
): ParsedFlowPayload | null {
  if (!payload) return null;
  if (payload.startsWith("flowstart:")) {
    const automationId = payload.slice("flowstart:".length);
    return automationId && !automationId.includes(":")
      ? { kind: "start", automationId }
      : null;
  }
  if (!payload.startsWith("flow:")) return null;
  const [automationId, step, option, ...rest] = payload
    .slice("flow:".length)
    .split(":");
  if (!automationId || rest.length > 0) return null;
  if (!/^\d+$/.test(step ?? "") || !/^\d+$/.test(option ?? "")) return null;
  return {
    kind: "answer",
    automationId,
    step: Number(step),
    option: Number(option),
  };
}

/** Answer buttons for a step, as title + payload pairs. */
export function buildStepReplies(
  automationId: string,
  stepIndex: number,
  step: FlowStep
): { title: string; payload: string }[] {
  return step.options.map((title, option) => ({
    title: title.slice(0, MAX_OPTION_LENGTH),
    payload: buildFlowAnswerPayload(automationId, stepIndex, option),
  }));
}

/**
 * Text for a step when its options cannot be shown as buttons (more options
 * than a private reply can carry, or a provider without quick replies): the
 * options are listed so the person can type one.
 */
export function renderStepAsText(step: FlowStep): string {
  if (step.options.length === 0) return step.text;
  return `${step.text}\n\n${step.options.map((o) => `• ${o}`).join("\n")}`;
}

export function isSessionLive(
  session: { status: string; updatedAt: Date },
  now: Date = new Date()
): boolean {
  return (
    session.status === "ACTIVE" &&
    now.getTime() - session.updatedAt.getTime() < FLOW_SESSION_TTL_MS
  );
}

/** One line per answer, for the log row written when a flow completes. */
export function summarizeAnswers(answers: FlowAnswer[]): string {
  return answers
    .map((a) => `${a.step + 1}. ${a.question.slice(0, 60)} = ${a.answer}`)
    .join("\n")
    .slice(0, 2000);
}
