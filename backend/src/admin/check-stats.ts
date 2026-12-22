import { ReportPayload } from '../reports/report.types';
import { CheckStatsRow } from '../storage/repos';

export const STATS_TIME_ZONE = 'Europe/Minsk';
export const UNSPECIFIED_MODEL_ID = '';
export const UNSPECIFIED_MODEL_LABEL = 'не указана';

export const STATS_PERIODS = ['week', 'month', 'quarter', 'year', 'all'] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];

export interface StatsModelCount {
  id: string;
  label: string;
  checks: number;
}

export interface StatsPeriodSlice {
  checks: number;
  models: StatsModelCount[];
}

export interface CheckStatsReport {
  journal_since: string | null;
  periods: Record<StatsPeriod, StatsPeriodSlice>;
}

const MINSK_OFFSET_MS = 3 * 60 * 60 * 1000;

export function statsProfileFromPayload(payload: ReportPayload | null | undefined): {
  id: string;
  label: string;
} {
  const raw = payload?.ai_profile;
  const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
  const label = typeof raw?.label === 'string' ? raw.label.trim() : '';
  if (!id && !label) return { id: UNSPECIFIED_MODEL_ID, label: UNSPECIFIED_MODEL_LABEL };
  return { id, label: label || id };
}

export function statsRowFromReport(row: {
  id: string;
  owner_login: string;
  created_at: string;
  payload: ReportPayload;
}): CheckStatsRow {
  const profile = statsProfileFromPayload(row.payload);
  return {
    id: row.id,
    created_at: row.created_at,
    owner_login: row.owner_login,
    ai_profile_id: profile.id,
    ai_profile_label: profile.label,
  };
}

export function periodStart(period: StatsPeriod, now: Date): Date | null {
  if (period === 'all') return null;
  const minsk = minskCalendar(now);
  if (period === 'week') {
    const mondayOffset = minsk.weekday === 0 ? 6 : minsk.weekday - 1;
    return minskMidnightUtc(minsk.year, minsk.month, minsk.day - mondayOffset);
  }
  if (period === 'month') return minskMidnightUtc(minsk.year, minsk.month, 1);
  if (period === 'quarter') {
    const quarterMonth = Math.floor((minsk.month - 1) / 3) * 3 + 1;
    return minskMidnightUtc(minsk.year, quarterMonth, 1);
  }
  return minskMidnightUtc(minsk.year, 1, 1);
}

export function aggregateCheckStats(rows: CheckStatsRow[], now: Date): CheckStatsReport {
  const journalSince = earliest(rows);
  const periods = {} as Record<StatsPeriod, StatsPeriodSlice>;
  for (const period of STATS_PERIODS) {
    periods[period] = sliceForPeriod(rows, periodStart(period, now));
  }
  return { journal_since: journalSince, periods };
}

function sliceForPeriod(rows: CheckStatsRow[], start: Date | null): StatsPeriodSlice {
  const startMs = start?.getTime() ?? Number.NEGATIVE_INFINITY;
  const matched = rows.filter((row) => new Date(row.created_at).getTime() >= startMs);
  const models = new Map<string, StatsModelCount & { latest: string }>();
  for (const row of matched) {
    const current = models.get(row.ai_profile_id);
    if (!current) {
      models.set(row.ai_profile_id, {
        id: row.ai_profile_id,
        label: row.ai_profile_label,
        checks: 1,
        latest: row.created_at,
      });
      continue;
    }
    current.checks += 1;
    if (row.created_at >= current.latest) {
      current.label = row.ai_profile_label;
      current.latest = row.created_at;
    }
  }
  return {
    checks: matched.length,
    models: [...models.values()]
      .map(({ latest: _latest, ...model }) => model)
      .sort((a, b) => b.checks - a.checks || a.label.localeCompare(b.label, 'ru')),
  };
}

function earliest(rows: CheckStatsRow[]): string | null {
  if (rows.length === 0) return null;
  return rows.reduce((min, row) => (row.created_at < min ? row.created_at : min), rows[0].created_at);
}

function minskCalendar(now: Date): { year: number; month: number; day: number; weekday: number } {
  const shifted = new Date(now.getTime() + MINSK_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

function minskMidnightUtc(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day) - MINSK_OFFSET_MS);
}
