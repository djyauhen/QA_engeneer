export const APP_CONFIG = 'APP_CONFIG';
export const RUNTIME = 'RUNTIME';
export const USERS_REPO = 'USERS_REPO';
export const SESSIONS_REPO = 'SESSIONS_REPO';
export const CATALOG_REPO = 'CATALOG_REPO';
export const CATALOG_QUERY_REPO = 'CATALOG_QUERY_REPO';
export const KEITARO_CATALOG_REPO = 'KEITARO_CATALOG_REPO';
export const REPORTS_REPO = 'REPORTS_REPO';
export const CHECK_STATS_REPO = 'CHECK_STATS_REPO';
export const RULES_REPO = 'RULES_REPO';
export const COSTS_REPO = 'COSTS_REPO';
export const ACTIVE_CHECKS_REPO = 'ACTIVE_CHECKS_REPO';
export const CHECK_ARCHIVES_REPO = 'CHECK_ARCHIVES_REPO';
export const LOGIN_ATTEMPTS_REPO = 'LOGIN_ATTEMPTS_REPO';
export const DB_PING = 'DB_PING';
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 10;

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const CATALOG_REFRESH_MS = 10 * 60 * 1000;
/** Unpacked check directories stay this long, then the file sweep may delete them. */
export const WORKDIR_KEEP_MS = 24 * 60 * 60 * 1000;
export const WORKDIR_SWEEP_MS = 60 * 60 * 1000;
export const PART_ATTEMPTS = 3;
export const CATALOG_LIMIT = 300;
export const AIO_PAGE_LIMIT = 50;

export const STEP_NAMES = [
  'catalog',
  'download_request',
  'notifications',
  'download_file',
  'unpack',
  'static',
  'ai_gate',
  'stand',
  'ai',
  'lighthouse',
  'report',
] as const;

export type StepName = (typeof STEP_NAMES)[number];

export type StepState =
  | 'pending'
  | 'running'
  | 'retrying'
  | 'waiting_user'
  | 'done'
  | 'failed'
  | 'skipped';

export const AI_STATUS_READY = 'Список готов';
export const AI_STATUS_WAITING = 'не запускался (ждут решения пользователя)';
export const AI_STATUS_SKIPPED = 'не запускался';
export const AI_STATUS_ERROR = 'ошибка после повторов';

export const LH_STATUS_DONE = 'выполнен';
export const LH_STATUS_SKIPPED = 'не запускался';
export const LH_STATUS_ERROR = 'ошибка после повторов';

export const LEASE_MS = 180_000;
export const LEASE_RENEW_MS = 60_000;

export const STATIC_SUMMARY_FAILED = 'есть failed';
export const STATIC_SUMMARY_WARNING = 'только warning';
export const STATIC_SUMMARY_PASSED = 'все passed';
export const STATIC_SUMMARY_INCOMPLETE = 'проверка не завершилась';

export const LOGIN_REFUSED = 'Отказ во входе';
export const FORBIDDEN_BODY = {
  error: 'forbidden',
  message: 'Недостаточно прав',
} as const;
