/**
 * Discord notification utilities for Mastra workflows.
 *
 * Uses the Discord Bot API (Authorization: Bot ...) so we can post messages
 * AND handle slash command / button interactions. The old webhook approach
 * was outbound-only; the bot token replaces it entirely.
 *
 * Required env vars:
 *   DISCORD_BOT_TOKEN   — Bot → Token in Discord Developer Portal
 *   DISCORD_APP_ID      — Application ID (top of the General Information page)
 *   DISCORD_CHANNEL_ID  — Channel where the bot posts results
 *   DISCORD_PUBLIC_KEY  — Public Key from General Information (the Discord adapter requires it)
 */

import type { z } from 'zod';
import type { dockerReportSchema } from '../mastra/workflows/docker-update-cycle-workflow';
import type { applyUpdatesReportSchema } from '../mastra/workflows/docker-apply-updates-workflow';
import { postMessage, getMessage, editMessage, buildApprovalComponents, MAX_APPROVAL_BUTTONS } from './discord-bot';
import { savePending, pruneExpired, findLivePending, markReminded, dropPending } from './discord-pending';

/** A review-first update waiting this long gets a reminder (and again every this long). */
export const WAITING_REMINDER_MS = 3 * 24 * 60 * 60 * 1000;

// ── Types ─────────────────────────────────────────────────────────────────────

export type DockerReport = z.infer<typeof dockerReportSchema>;
export type ApplyReport = z.infer<typeof applyUpdatesReportSchema>;

interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}

// ── Colors ────────────────────────────────────────────────────────────────────

const COLOR_GREEN  = 0x00b894;
const COLOR_YELLOW = 0xfdcb6e;
const COLOR_RED    = 0xd63031;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Discord field values are capped at 1024 chars. */
function trunc(s: string, max = 1024): string {
  return s.length <= max ? s : s.slice(0, max - 3) + '...';
}

/** "ℹ" lines for things worth knowing that need no action. */
function infoLines(info: string[] | undefined): string {
  return (info ?? []).map(i => `\n  ℹ ${i}`).join('');
}

function channelId(): string {
  const id = process.env.DISCORD_CHANNEL_ID;
  if (!id) throw new Error('DISCORD_CHANNEL_ID is not set');
  return id;
}

async function send(embed: DiscordEmbed, components?: object[]): Promise<string> {
  const ch = channelId();
  const payload: Record<string, unknown> = { embeds: [embed] };
  if (components) payload.components = components;
  return (await postMessage(ch, payload)).id;
}

// ── Update-check report formatter ─────────────────────────────────────────────

/**
 * The report's footer: when it was checked, and the containers the check left
 * out because the owner updates them by hand (compose stacks, no Unraid
 * template). Discord caps footers at 2048 characters.
 */
export function reportFooter(checkedAt: string, leftToYou: string[]): string {
  const text = leftToYou.length
    ? `Checked at ${checkedAt} · Not checked, you update these yourself (compose or no Unraid template): ${leftToYou.join(', ')}`
    : `Checked at ${checkedAt}`;
  return text.length > 2048 ? `${text.slice(0, 2045)}...` : text;
}

export type NotifyMode = 'always' | 'actionable';

/**
 * Posts the update-check embed to Discord.
 *
 * Colour: green = nothing to approve, yellow = review-first updates, red = registry errors.
 *
 * Review-first updates that already have a live approval at the same target
 * version are listed but get no new buttons, so the daily check doesn't post
 * the same approval prompt every day. A new version re-prompts (and the older
 * buttons for that container stop working).
 *
 * Review-first updates still waiting keep their warnings in the report. One
 * waiting WAITING_REMINDER_MS or more gets a reminder: the daily check posts
 * for it (and again every WAITING_REMINDER_MS while it waits).
 *
 * Containers can be updated outside the bot (Unraid's Docker tab, a manual
 * pull). A waiting approval for a container this check found up to date is
 * dropped, and the report says it was updated elsewhere, so old buttons and
 * reminders don't linger.
 *
 * mode "actionable" (the daily cron) posts nothing when there is nothing new:
 * no safe updates being applied, no new review-first updates, no reminders,
 * no approvals dropped and no errors.
 * mode "always" (/docker-check) always posts.
 *
 * One message per check: the report, with the approval buttons attached. When
 * updates are applied, the apply results are added to this same message.
 *
 * Returns the message id, or null when nothing was posted.
 */
export async function notifyUpdateReport(report: DockerReport, mode: NotifyMode = 'always'): Promise<string | null> {
  const { summary, safeToUpdate, reviewFirst, registryErrors, skip } = report;

  pruneExpired();
  const updatedElsewhere = dropPending(report.upToDate);
  const newReview = reviewFirst.filter((c) => {
    const live = findLivePending(c.containerName);
    return !live || live.latestVersion !== c.latestVersion;
  });
  const now = Date.now();
  const waitingReview = reviewFirst
    .filter((c) => !newReview.includes(c))
    .map((c) => {
      const live = findLivePending(c.containerName);
      const since = live?.createdAt ?? now;
      const due =
        now - since >= WAITING_REMINDER_MS && (!live?.remindedAt || now - live.remindedAt >= WAITING_REMINDER_MS);
      return { c, days: Math.floor((now - since) / 86_400_000), due };
    });
  const reminders = waitingReview.filter((w) => w.due);

  if (
    mode === 'actionable' &&
    safeToUpdate.length === 0 &&
    newReview.length === 0 &&
    reminders.length === 0 &&
    updatedElsewhere.length === 0 &&
    registryErrors.length === 0
  ) {
    return null;
  }

  let color = COLOR_GREEN;
  if (registryErrors.length > 0) color = COLOR_RED;
  else if (reviewFirst.length > 0) color = COLOR_YELLOW;

  // What needs the owner comes first; the routine "Updating now" list after it.
  const fields: DiscordEmbed['fields'] = [];

  const reviewLine = (c: (typeof reviewFirst)[number]) => {
    const warns = c.warnings.map(w => `  ⚠ ${w}`).join('\n');
    return `• **${c.containerName}** \`${c.currentVersion}\` → \`${c.latestVersion}\`\n${warns}${infoLines(c.info)}`;
  };

  if (newReview.length > 0) {
    fields.push({ name: `🟡 Review First (${newReview.length})`, value: trunc(newReview.map(reviewLine).join('\n')) });
  }

  if (waitingReview.length > 0) {
    const lines = waitingReview
      .map(({ c, days }) => `${reviewLine(c)}\n  ⏳ waiting ${days === 0 ? 'since today' : `${days} day${days === 1 ? '' : 's'}`}`)
      .join('\n');
    const name = reminders.length
      ? `⏰ Reminder: still waiting for approval (${waitingReview.length}); use the buttons on the earlier check`
      : `⏳ Still waiting for approval (${waitingReview.length})`;
    fields.push({ name: name.slice(0, 256), value: trunc(lines) });
  }

  if (updatedElsewhere.length > 0) {
    const lines = updatedElsewhere
      .map((c) => `• **${c.containerName}** (was waiting for \`${c.latestVersion}\`): now up to date, approval cleared`)
      .join('\n');
    fields.push({ name: `✅ Updated outside the bot (${updatedElsewhere.length})`, value: trunc(lines) });
  }

  if (safeToUpdate.length > 0) {
    const lines = safeToUpdate
      .map(c => `• **${c.containerName}** \`${c.currentVersion}\` → \`${c.latestVersion}\`\n  ${c.changesSummary}${infoLines(c.info)}`)
      .join('\n');
    fields.push({ name: `🟢 Updating now (${safeToUpdate.length})`, value: trunc(lines) });
  }

  if (skip.length > 0) {
    const lines = skip.map(c => `• **${c.containerName}** — ${c.reason}`).join('\n');
    fields.push({ name: `⏭ Skipped (${skip.length})`, value: trunc(lines) });
  }

  if (registryErrors.length > 0) {
    const lines = registryErrors.map(c => `• **${c.containerName}** — ${c.error}`).join('\n');
    fields.push({ name: `❌ Registry Errors (${registryErrors.length})`, value: trunc(lines) });
  }

  // Approval buttons only for review-first updates that aren't already waiting.
  let components: object[] | undefined;
  if (newReview.length > 0) {
    const runId = `run-${Date.now()}`;
    const pending = newReview.map(c => ({
      containerName: c.containerName,
      currentVersion: c.currentVersion,
      latestVersion: c.latestVersion,
      warnings: c.warnings,
    }));
    savePending(runId, channelId(), pending);

    const shown = Math.min(pending.length, MAX_APPROVAL_BUTTONS);
    const more = pending.length > shown ? ` Only ${shown} buttons fit; **Apply All** covers all ${pending.length}.` : '';
    fields.push({
      name: '👇 Approval',
      value: `Use the buttons below to apply the review-first updates. They work for **7 days** or until a newer check replaces them.${more}`,
    });
    components = buildApprovalComponents(runId, pending);
  }

  const id = await send(
    {
      title: '🐳 Docker Update Check',
      description: summary.headline,
      color,
      fields,
      footer: { text: reportFooter(summary.checkedAt, report.leftToYou ?? []) },
      timestamp: summary.checkedAt,
    },
    components,
  );
  markReminded(reminders.map((w) => w.c.containerName), now);
  return id;
}

// ── Apply-updates report formatter ────────────────────────────────────────────

/**
 * Posts the apply-updates result embed to Discord.
 *
 * Colour:
 *   green  = all succeeded + verified
 *   yellow = some unverified (Unraid still pulling)
 *   red    = any failures
 */
export async function notifyApplyReport(report: ApplyReport, reportMessageId?: string): Promise<void> {
  const { summary, succeeded, failed, skipped, verification, appliedAt, dryRun } = report;

  const color =
    failed.length > 0
      ? COLOR_RED
      : summary.unverified > 0
        ? COLOR_YELLOW
        : COLOR_GREEN;

  const fields: DiscordEmbed['fields'] = [];

  if (succeeded.length > 0) {
    const lines = succeeded.map(c => `• **${c.containerName}** — ${c.message}`).join('\n');
    fields.push({ name: `✅ Succeeded (${succeeded.length})`, value: trunc(lines) });
  }

  if (failed.length > 0) {
    const lines = failed.map(c => `• **${c.containerName}** — ${c.error ?? c.message}`).join('\n');
    fields.push({ name: `❌ Failed (${failed.length})`, value: trunc(lines) });
  }

  if (skipped.length > 0) {
    const lines = skipped.map(c => `• **${c.containerName}** — ${c.reason}`).join('\n');
    fields.push({ name: `⏭ Skipped at Preflight (${skipped.length})`, value: trunc(lines) });
  }

  if (verification.length > 0) {
    const lines = verification
      .map(c => `${c.verified ? '✅' : '⏳'} **${c.containerName}**`)
      .join('\n');
    fields.push({ name: '🔍 Verification', value: trunc(lines) });
  }

  const titleSuffix = dryRun ? ' (Dry Run)' : '';

  const embed: DiscordEmbed = {
    title: `🐳 Docker Updates Applied${titleSuffix}`,
    description: summary.headline,
    color,
    fields,
    footer: { text: `Completed at ${appliedAt}` },
    timestamp: appliedAt,
  };

  // Add the results to the check report's message, so a run is one message.
  if (reportMessageId) {
    try {
      const ch = channelId();
      const original = await getMessage(ch, reportMessageId);
      await editMessage(ch, reportMessageId, { embeds: [...(original.embeds ?? []).slice(0, 1), embed] });
      return;
    } catch (err) {
      console.error('[discord-tools] could not add results to the report message; posting them instead:', err);
    }
  }
  await send(embed);
}
