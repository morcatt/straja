// Emergency brake and raid detector (PROMPT.md invariant 5 and 4.1 layer 4).
// Pure logic with an injected clock: tested without waiting.

export interface BrakeOptions {
  /** Hard actions allowed inside the window before the brake trips. */
  maxHardActions: number;
  /** The same for people banned at the door for their name: these come in waves, so the limit is higher. */
  maxNameBans: number;
  windowMs: number;
  /** Joins inside `raidWindowMs` that count as a raid. */
  raidJoins: number;
  raidWindowMs: number;
  /** How long a raid suppresses the brake (the flood is then explained). */
  raidHoldMs: number;
}

export const DEFAULT_BRAKE: BrakeOptions = {
  maxHardActions: 10,
  maxNameBans: 30,
  windowMs: 5 * 60_000,
  raidJoins: 20,
  raidWindowMs: 60_000,
  raidHoldMs: 10 * 60_000,
};

export interface ChatBrakeState {
  hardActionsAt: number[];
  nameBansAt: number[];
  joinsAt: number[];
  raidUntil: number;
}

export function newBrakeState(): ChatBrakeState {
  return { hardActionsAt: [], nameBansAt: [], joinsAt: [], raidUntil: 0 };
}

const prune = (xs: number[], now: number, windowMs: number): number[] =>
  xs.filter((t) => now - t <= windowMs);

/** Records a join and updates the raid state. */
export function recordJoin(s: ChatBrakeState, now: number, o: BrakeOptions): void {
  s.joinsAt = prune([...s.joinsAt, now], now, o.raidWindowMs);
  if (s.joinsAt.length >= o.raidJoins) {
    s.raidUntil = now + o.raidHoldMs;
  }
}

export function inRaid(s: ChatBrakeState, now: number): boolean {
  return now < s.raidUntil;
}

/**
 * Records one hard action (delete_ban, mute, delete_explain).
 * Returns true when the brake trips now: the caller must switch the chat to observe mode.
 * During a raid the brake does not trip, because the spike is expected.
 */
export function recordHardAction(s: ChatBrakeState, now: number, o: BrakeOptions): boolean {
  s.hardActionsAt = prune([...s.hardActionsAt, now], now, o.windowMs);
  if (inRaid(s, now)) return false;
  return s.hardActionsAt.length > o.maxHardActions;
}

/** The same brake for bans at the door (spam in the name). A forbidden word that is too wide must not empty the group. */
export function recordNameBan(s: ChatBrakeState, now: number, o: BrakeOptions): boolean {
  s.nameBansAt = prune([...s.nameBansAt, now], now, o.windowMs);
  if (inRaid(s, now)) return false;
  return s.nameBansAt.length > o.maxNameBans;
}
