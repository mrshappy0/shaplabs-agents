/**
 * Cost control for the Discord chat agent (dockerManagerAgent).
 *
 * Chat was the one LLM path with no spending limit: gpt-5.2, up to 12 steps
 * per message, with up to 32k tokens of history in every step. Two Mastra
 * processors now cover it:
 *
 *   1. ChatModelRouter (wraps Mastra's ModelSelectionProcessor) sends plain
 *      read-only questions ("what's pending?", "what are you ignoring?") to
 *      gpt-5-mini. Everything else stays on gpt-5.2. See keepStrongModel() for
 *      why a turn that could change something never reaches the cheap model.
 *   2. TokenCostControl, twice: a per-message ceiling (stops a runaway tool
 *      loop) and a rolling 24-hour ceiling for all chat. Both read the cost
 *      Mastra records in observability storage (DuckDB, see ../storage.ts).
 *
 * The monitor agents and the post-update watchdog keep their own budgets in
 * src/autonomy/budget.ts; see docs/design-event-driven-agents.md for why.
 */
import { openai } from '@ai-sdk/openai';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import {
  ModelSelectionProcessor,
  TokenCostControl,
  type InputProcessor,
  type ModelSelectionChoicesOptions,
  type ModelSelectionDecision,
  type ProcessInputArgs,
  type ProcessInputStepArgs,
  type ProcessInputStepResult,
  type Processor,
  type ProcessorViolation,
  type TokenCostControlTripwireMetadata,
} from '@mastra/core/processors';
import { agentLog, postAlert } from '../../autonomy/budget';

export const CHAT_STRONG_MODEL = 'openai/gpt-5.2';
export const CHAT_CHEAP_MODEL = 'openai/gpt-5-mini';
/**
 * Decides the route. OpenAI's decision endpoint returns a probability for each
 * choice (needed for the confidence threshold); gpt-6-luna is the documented
 * model for it, at $0.10 per million input tokens.
 */
export const ROUTER_DECISION_MODEL = 'gpt-6-luna';
/**
 * Confidence the classifier must have that a message is read-only.
 *
 * 0.85 routed nothing in prod: the instructions below tell the classifier to
 * doubt, so plain lookups ("what's pending?") came back at 0.72-0.84 and all
 * stayed on gpt-5.2. 0.65 still needs a clear lean towards read-only, after
 * keepStrongModel() has already kept actions and diagnoses away, and a wrong
 * route only costs answer quality: the cheap model gets read-only tools.
 */
export const ROUTER_MIN_PROBABILITY = 0.65;

/**
 * The only tools a turn on the cheap model may call: all only read. The
 * names are the agent's tool keys plus the tool ids, so either form matches.
 */
export const READ_ONLY_CHAT_TOOLS = [
  'checkDockerUpdates',
  'check-docker-updates',
  'listAgentAlerts',
  'list-agent-alerts',
  'queryHomeData',
  'query-home-data',
  'learnedScheduleStatus',
  'learned-schedule-status',
];

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** USD all chat may cost in any rolling 24 hours. */
export function chatDailyBudgetUsd(): number {
  return envNumber('CHAT_DAILY_BUDGET_USD', 2);
}

/** USD one chat message (all its steps) may cost. */
export function chatTurnBudgetUsd(): number {
  return envNumber('CHAT_TURN_BUDGET_USD', 0.5);
}

export function chatRoutingEnabled(): boolean {
  return process.env.CHAT_MODEL_ROUTING !== 'off';
}

// ── Routing ───────────────────────────────────────────────────────────────────

/** Asks to change something, confirms an earlier proposal, or is polite phrasing of one. */
const ACTION_WORDS =
  /\b(update|upgrade|apply|install|roll\s*back|rollback|restart|reboot|stop|start|remove|delete|ignore|unignore|mute|unmute|silence|snooze|note|remember|forget|yes|yeah|yep|yup|ok|okay|sure|go|go ahead|do it|confirm|approve|proceed|dry[- ]?run|please|can you|could you|would you|will you)\b/i;
/** Needs judgement rather than a lookup. */
const DIAGNOSIS_WORDS =
  /\b(why|fail\w*|error\w*|broke\w*|crash\w*|diagnos\w*|debug\w*|logs?|fix\w*|wrong|issue|problem|regress\w*|safe|risk\w*|should|compare|explain)\b/i;
const QUESTION_START = /^(what|which|who|when|where|how|is|are|was|were|any|anything|list|show|status|tell me)\b/i;
const MAX_CHEAP_LENGTH = 300;

/**
 * Plain-code check that runs before the classifier. Returns why a message must
 * stay on gpt-5.2, or null when the classifier may consider the cheap model.
 *
 * It errs towards gpt-5.2: a message that changes something, confirms a
 * proposal ("yes", "do sonarr"), asks for a diagnosis, or isn't clearly a
 * question never reaches the classifier. The classifier only sees the latest
 * message, so a bare "yes" can't be judged by it; this check catches that.
 */
export function keepStrongModel(text: string): string | null {
  const t = text.trim();
  if (!t) return 'empty';
  if (t.length > MAX_CHEAP_LENGTH) return 'long message';
  if (ACTION_WORDS.test(t)) return 'asks for or confirms an action';
  if (DIAGNOSIS_WORDS.test(t)) return 'needs a diagnosis or judgement';
  if (!t.includes('?') && !QUESTION_START.test(t)) return 'not a question';
  return null;
}

export function latestUserText(messages: MastraDBMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const parts = m.content.parts ?? [];
    const text = parts.map((p) => (p.type === 'text' && 'text' in p && typeof p.text === 'string' ? p.text : '')).join(' ').trim();
    return text || (typeof m.content.content === 'string' ? m.content.content.trim() : '');
  }
  return '';
}

type Inner = Pick<Processor, 'processInput' | 'processInputStep'> & { __registerMastra?: (mastra: Mastra) => void };

const GUARDED = 'chatRouterGuarded';

/**
 * Longest the routing decision may take. It runs before the first model step,
 * outside `modelSettings.timeout` (CHAT_TIMEOUT in timeouts.ts), so it needs
 * its own cap; on timeout the message stays on gpt-5.2.
 */
export const ROUTER_TIMEOUT_MS = 10_000;

/**
 * ModelSelectionProcessor with two safety layers around it:
 *   - keepStrongModel() runs first; when it fires, the classifier isn't asked.
 *   - A turn routed to the cheap model gets only the read-only tools, so even a
 *     wrong route can't apply updates or change alerts and notes.
 */
export class ChatModelRouter implements Processor<'chat-model-router'> {
  readonly id = 'chat-model-router';
  readonly name = 'Chat model router';

  constructor(
    private readonly inner: Inner,
    private readonly log: (event: string, fields: Record<string, string | number | boolean>) => void = agentLog,
    private readonly timeoutMs = ROUTER_TIMEOUT_MS,
  ) {}

  __registerMastra(mastra: Mastra): void {
    this.inner.__registerMastra?.(mastra);
  }

  async processInput(args: ProcessInputArgs) {
    const reason = keepStrongModel(latestUserText(args.messages));
    if (reason) {
      args.state[GUARDED] = true;
      this.log('chat.route', { model: CHAT_STRONG_MODEL, by: 'rules', reason });
      return args.messages;
    }
    if (!this.inner.processInput) return args.messages;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs);
    });
    try {
      const result = await Promise.race([this.inner.processInput(args), timedOut]);
      if (result !== 'timeout') return result;
    } finally {
      clearTimeout(timer);
    }
    args.state[GUARDED] = true;
    this.log('chat.route', { model: CHAT_STRONG_MODEL, by: 'classifier', abstained: 'timeout' });
    return args.messages;
  }

  async processInputStep(args: ProcessInputStepArgs): Promise<ProcessInputStepResult> {
    if (args.state[GUARDED] || !this.inner.processInputStep) return {};
    const result = (await this.inner.processInputStep(args)) as ProcessInputStepResult | undefined;
    // Only the cheap model is an override; gpt-5.2 is the agent's own model.
    if (result?.model !== CHAT_CHEAP_MODEL) return {};
    return { model: CHAT_CHEAP_MODEL, activeTools: READ_ONLY_CHAT_TOOLS };
  }
}

function logDecision(decision: ModelSelectionDecision): void {
  agentLog('chat.route', {
    model: typeof decision.model === 'string' ? decision.model : CHAT_STRONG_MODEL,
    by: 'classifier',
    ...(decision.choice ? { choice: decision.choice } : {}),
    ...(decision.probability !== undefined ? { probability: Number(decision.probability.toFixed(3)) } : {}),
    ...(decision.abstained ? { abstained: decision.abstained } : {}),
  });
}

type DecisionModel = ModelSelectionChoicesOptions['model'];

/** `decisionModel` is replaceable for tests; the default calls OpenAI. */
export function chatModelRouter(
  // The AI SDK's decision model; its type comes from a newer @ai-sdk/provider
  // patch release than the one Mastra bundles, hence the cast.
  decisionModel: DecisionModel = openai.decisionModel(ROUTER_DECISION_MODEL) as unknown as DecisionModel,
): ChatModelRouter {
  const inner = new ModelSelectionProcessor({
    id: 'chat-model-selection',
    model: decisionModel,
    instructions:
      'Pick the model for a homelab chat bot that manages Docker container updates and monitor alerts. ' +
      'Choose read-only only when you are sure the message is a plain question that changes nothing and ' +
      'needs no diagnosis or judgement. When in doubt, choose act-or-diagnose.',
    choices: [
      {
        name: 'read-only',
        model: CHAT_CHEAP_MODEL,
        criteria:
          'A plain question or small talk that only needs a lookup: which updates are pending, a ' +
          "container's version or update status, what the monitor agents report or ignore, what a word means.",
      },
      {
        name: 'act-or-diagnose',
        model: CHAT_STRONG_MODEL,
        criteria:
          'Anything that may change something (apply or update containers, ignore or mute alerts, add or ' +
          'remove notes), answers or confirms an earlier question, or needs judgement: why something ' +
          'failed, errors, logs, whether an update is safe, comparing options.',
      },
    ],
    minProbability: ROUTER_MIN_PROBABILITY,
    onDecision: logDecision,
  });
  return new ChatModelRouter(inner);
}

// ── Spending limits ───────────────────────────────────────────────────────────

const usd = (n: number) => `$${n.toFixed(2)}`;
let softAlertSentFor: string | undefined;

/** Discord heads-up when chat reaches 80% of its 24-hour budget, at most once a UTC day. */
export async function onChatBudgetViolation(violation: ProcessorViolation, now = new Date()): Promise<void> {
  // Warn strategy and soft threshold: TokenCostControlViolationDetail ({ usage: number, limit }).
  // Block strategy: the runner passes the tripwire metadata ({ usage: { estimatedCost }, maxCost }).
  const detail = (violation.detail ?? {}) as {
    threshold?: 'soft' | 'hard';
    scope?: string;
    usage?: number | { estimatedCost?: number | null };
    limit?: number;
    maxCost?: number;
  };
  const threshold = detail.threshold ?? 'hard';
  const spent = typeof detail.usage === 'number' ? detail.usage : (detail.usage?.estimatedCost ?? 0);
  const limit = detail.limit ?? detail.maxCost ?? chatDailyBudgetUsd();
  agentLog('chat.budget', { threshold, scope: detail.scope ?? '', spentUsd: Number(spent.toFixed(4)), limitUsd: limit });
  if (threshold !== 'soft') return;
  const day = now.toISOString().slice(0, 10);
  if (softAlertSentFor === day) return;
  softAlertSentFor = day;
  await postAlert(
    `💸 **Chat budget**: ~${usd(spent)} of ${usd(limit)} used in the last 24 hours. ` +
      'At the limit I stop answering chat messages until older spend leaves the 24-hour window; ' +
      'slash commands, Apply buttons, the daily check and the monitor agents keep working. ' +
      'Raise `CHAT_DAILY_BUDGET_USD` if this is expected.',
  );
}

/** Test hook. */
export function resetChatBudgetAlerts(): void {
  softAlertSentFor = undefined;
}

export function chatCostControls(): TokenCostControl[] {
  // Stops one message that keeps calling tools; checked before every step.
  const perTurn = new TokenCostControl({
    maxCost: () => chatTurnBudgetUsd(),
    scope: 'run',
    message: 'chat turn cost limit ({usage}/{limit})',
  });
  // All chat in the Discord channel (memory resource "discord"), rolling 24 h.
  const daily = new TokenCostControl({
    maxCost: () => chatDailyBudgetUsd(),
    scope: 'resource',
    window: '24h',
    warnAtPercent: 80,
    includeBreakdown: true,
    message: 'chat daily cost limit ({usage}/{limit})',
  });
  perTurn.onViolation = onChatBudgetViolation;
  daily.onViolation = onChatBudgetViolation;
  return [perTurn, daily];
}

/** Input processors for dockerManagerAgent: limits first, then routing. */
export function chatInputProcessors(): InputProcessor[] {
  return [...chatCostControls(), ...(chatRoutingEnabled() ? [chatModelRouter()] : [])];
}

type TripwireLike = { processorId?: string; metadata?: unknown } | undefined;

/** What to post in Discord when a cost limit stopped a chat message, or undefined if none did. */
export function budgetReply(tripwire: TripwireLike): string | undefined {
  if (tripwire?.processorId !== 'token-cost-control') return undefined;
  const meta = (tripwire.metadata ?? {}) as Partial<TokenCostControlTripwireMetadata>;
  const spent = meta.usage?.estimatedCost ?? 0;
  if (meta.scope === 'run') {
    const limit = meta.maxCost ?? chatTurnBudgetUsd();
    return (
      `🛑 I stopped this request: it had cost ~${usd(spent)}, over the ${usd(limit)} limit for one message. ` +
      'Try asking for one thing at a time. Raise `CHAT_TURN_BUDGET_USD` if this is expected.'
    );
  }
  const limit = meta.maxCost ?? chatDailyBudgetUsd();
  return (
    `🛑 **Chat budget used**: ~${usd(spent)} in the last 24 hours (limit ${usd(limit)}). ` +
    "I'll answer again once older messages leave the 24-hour window. Slash commands, Apply buttons, " +
    'the daily check and the monitor agents still work. Raise `CHAT_DAILY_BUDGET_USD` to lift it.'
  );
}
