/**
 * Who may approve updates (buttons) and change what the agents ignore (chat).
 * DISCORD_APPROVER_IDS is a comma-separated list of Discord user ids. Unset
 * means anyone who can see the channel.
 */
export function approverIds(): string[] {
  return (process.env.DISCORD_APPROVER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isApproverId(userId: string | undefined | null): boolean {
  const allowed = approverIds();
  if (allowed.length === 0) return true;
  return !!userId && allowed.includes(userId);
}
