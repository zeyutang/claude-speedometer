// How long history is kept: for as long as Claude Code keeps its transcripts
// (see `cleanupPeriodDays` in `./claudeSettings`), by whole UTC months.
//
// The period last in force is remembered in the shared state. A longer one takes
// its place at once, while a shorter one, which a setting removed or mistyped
// gives too, deletes nothing that the one in force would keep until the user has
// agreed to it. What a cleanup does, and what an answer settles, are worked out
// here, and carried out by the leader (see `./leader`).

import { Retention, utcMonthKey } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A shorter period, for the user to agree to or not. */
export interface PeriodQuestion {
  /** The period in force, in days, or undefined where none is remembered. */
  from?: number;
  /** The shorter one, which the settings give now. */
  to: number;
  /** How many months of history it would delete. */
  months: number;
}

/** What the user said to it. Undefined where the question was closed. */
export type PeriodAnswer = "delete" | "keep" | undefined;

/** Where the period comes from, and the user's word on a shorter one. A test
 *  stands in its own. */
export interface PeriodSource {
  /** Claude Code's period in days, read afresh, or undefined where it cannot be
   *  told. */
  current(): number | undefined;
  /** Put a question to the user. */
  ask(question: PeriodQuestion): PromiseLike<PeriodAnswer>;
}

/** A source that can never tell the period, so that nothing is deleted. */
export const NO_PERIOD: PeriodSource = {
  current: () => undefined,
  ask: () => Promise.resolve(undefined),
};

/** What a cleanup comes to. */
export interface CleanupPlan {
  /** What is settled as of now, to be remembered. */
  retention: Retention;
  /** The first month to keep. Undefined where nothing is to be deleted. */
  keepFrom?: string;
  /** What to ask before deleting any more. */
  question?: PeriodQuestion;
}

/**
 * What a cleanup does under the period the settings give now, `current`.
 *
 * Without a period in force, that one is taken as long as no month has been
 * filed. Otherwise a longer one may have been in force before, as when the
 * shared state was lost, so nothing is deleted until the user agrees.
 *
 * `filed` are the months that have a file, and `held` those with turns or daily
 * costs in the shared state. `pid` is the process id of the VS Code running.
 */
export function planCleanup(
  settled: Retention,
  current: number | undefined,
  filed: readonly string[],
  held: ReadonlySet<string>,
  nowMs: number,
  pid: number,
): CleanupPlan {
  if (current === undefined) return { retention: settled };
  const { days, declined, closed } = settled;
  const taken = days === undefined ? filed.length === 0 : current > days;
  const retention = taken ? { ...settled, days: current } : settled;
  const inForce = retention.days;
  const plan: CleanupPlan = {
    retention,
    keepFrom:
      inForce === undefined ? undefined : firstMonthKept(inForce, nowMs),
  };
  if (inForce === current || declined?.includes(current)) return plan;
  if (closed?.days === current && closed.pid === pid) return plan;
  const { keepFrom = "" } = plan;
  const first = firstMonthKept(current, nowMs);
  const months = new Set(
    [...filed, ...held].filter((month) => month >= keepFrom && month < first),
  );
  if (months.size === 0) return plan;
  return {
    ...plan,
    question: { from: inForce, to: current, months: months.size },
  };
}

/** What is settled once a question is answered. An answer counts only while the
 *  period in force and the one the settings give are still those it was asked
 *  about. */
export function settleAnswer(
  settled: Retention,
  question: PeriodQuestion,
  answer: PeriodAnswer,
  current: number | undefined,
  pid: number,
): Retention {
  const { from, to } = question;
  if (settled.days !== from || current !== to) return settled;
  const { closed: _, ...rest } = settled;
  if (answer === "delete") return { ...rest, days: to };
  if (answer === "keep") {
    return { ...rest, declined: [...(rest.declined ?? []), to] };
  }
  return { ...rest, closed: { days: to, pid } };
}

/**
 * The first UTC month kept under a period of `days`. A month goes once its last
 * day is past the period, so the month holding the oldest instant still within
 * it is kept.
 *
 * So are this month and the last one, which the stats tab totals, by the days of
 * the local time zone as well as by UTC ones, since either can be picked there at
 * any time. East of UTC, a local month starts on the last day of the UTC month
 * before, and that one is then kept too.
 */
export function firstMonthKept(days: number, nowMs: number): string {
  const now = new Date(nowMs);
  const oldest = Math.min(
    nowMs - days * DAY_MS,
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1),
    new Date(now.getFullYear(), now.getMonth() - 1).getTime(),
  );
  // A period can be longer than a date can go back, which is no month at all.
  return utcMonthKey(Math.max(0, oldest));
}

/** How far back history goes, for saying so. */
export interface KeptHistory {
  /** The period it is kept for, in days. */
  days: number;
  /** When the first month kept under it starts. */
  fromMs: number;
  /** Claude Code's own period, where that is a shorter one. */
  setting?: number;
}

/** How far back history goes under the period in force and the one the settings
 *  give now. A longer one than that in force already counts, since a cleanup
 *  takes it before it deletes anything. Undefined where neither is known. */
export function keptHistory(
  settled: Retention | undefined,
  current: number | undefined,
  nowMs: number,
): KeptHistory | undefined {
  const days = Math.max(settled?.days ?? 0, current ?? 0);
  if (days === 0) return undefined;
  return {
    days,
    fromMs: Date.parse(firstMonthKept(days, nowMs)),
    setting: current !== undefined && current < days ? current : undefined,
  };
}

/** A question as put to the user. */
export function questionText({ from, to, months }: PeriodQuestion): string {
  const days = to === 1 ? "1 day" : `${to} days`;
  const keeps =
    from === undefined
      ? `keeps its transcripts for ${days}`
      : `now keeps its transcripts for ${days} instead of ${from}`;
  const past =
    months === 1
      ? "the 1 month of it past that? It"
      : `the ${months} months of it past that? They`;
  return (
    `Claude Speedometer: Claude Code ${keeps} (cleanupPeriodDays), and your ` +
    `usage history is kept for as long. Delete ${past} cannot be recovered.`
  );
}
