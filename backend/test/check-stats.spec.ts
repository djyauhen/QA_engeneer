import request from 'supertest';
import { periodStart } from '../src/admin/check-stats';
import { ReportPayload } from '../src/reports/report.types';
import { MemoryCheckStatsRepo } from '../src/storage/memory-repos';
import { createTestApp, TestApp } from './app';

function payload(
  id: string,
  owner: string,
  createdAt: string,
  profile?: { id: string; label: string },
): ReportPayload {
  return {
    report_id: id,
    human_id: '359226',
    name: 'Demo',
    owner_login: owner,
    created_at: createdAt,
    countries: ['CA'],
    languages: ['en'],
    steps: [],
    static: { summary: 'все passed', items: [] },
    ai: { status: 'Список готов', findings: [], decision: null },
    lighthouse: { status: 'выполнен', mobile: null, desktop: null },
    replaced_previous_stand: false,
    ...(profile ? { ai_profile: profile as ReportPayload['ai_profile'] } : {}),
  };
}

describe('check stats periods', () => {
  it('starts calendar periods at midnight Europe/Minsk', () => {
    const now = new Date('2026-12-22T09:00:00.000Z');
    expect(periodStart('week', now)?.toISOString()).toBe('2026-12-20T21:00:00.000Z');
    expect(periodStart('month', now)?.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(periodStart('quarter', now)?.toISOString()).toBe('2026-09-30T21:00:00.000Z');
    expect(periodStart('year', now)?.toISOString()).toBe('2025-12-31T21:00:00.000Z');
    expect(periodStart('all', now)).toBeNull();
  });
});

describe('GET /admin/check-stats', () => {
  let ctx: TestApp;
  let tl: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    const login = await request(ctx.app.getHttpServer()).post('/session').send({ login: 'env-tl', password: 'env-tl-pass' });
    tl = login.body.session_id;
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('refuses QA and returns empty journal for TL', async () => {
    await request(ctx.app.getHttpServer())
      .post('/admin/users')
      .set('x-session-id', tl)
      .send({ login: 'qa-1', password: 'qa-pass-value', role: 'QA' });
    const qa = await request(ctx.app.getHttpServer()).post('/session').send({ login: 'qa-1', password: 'qa-pass-value' });
    const denied = await request(ctx.app.getHttpServer()).get('/admin/check-stats').set('x-session-id', qa.body.session_id);
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'forbidden', message: 'Недостаточно прав' });

    const empty = await request(ctx.app.getHttpServer()).get('/admin/check-stats').set('x-session-id', tl);
    expect(empty.status).toBe(200);
    expect(empty.body.journal_since).toBeNull();
    expect(empty.body.periods.all).toEqual({ checks: 0, models: [] });
    expect(empty.body.verdict).toBeUndefined();
  });

  it('counts checks and models inside calendar periods', async () => {
    const now = new Date();
    const stats = ctx.repos.checkStats as MemoryCheckStatsRepo;
    await stats.insert({
      id: '11111111-1111-4111-8111-111111111111',
      created_at: now.toISOString(),
      owner_login: 'qa-a',
      ai_profile_id: 'deepseek',
      ai_profile_label: 'DeepSeek',
    });
    await stats.insert({
      id: '22222222-2222-4222-8222-222222222222',
      created_at: now.toISOString(),
      owner_login: 'qa-a',
      ai_profile_id: 'deepseek',
      ai_profile_label: 'DeepSeek',
    });
    const lastYear = new Date(now);
    lastYear.setFullYear(lastYear.getFullYear() - 1);
    await stats.insert({
      id: '33333333-3333-4333-8333-333333333333',
      created_at: lastYear.toISOString(),
      owner_login: 'qa-b',
      ai_profile_id: 'qwen',
      ai_profile_label: 'Qwen 3.7 Plus',
    });

    const response = await request(ctx.app.getHttpServer()).get('/admin/check-stats').set('x-session-id', tl);
    expect(response.status).toBe(200);
    expect(response.body.periods.week.checks).toBe(2);
    expect(response.body.periods.week.models).toEqual([{ id: 'deepseek', label: 'DeepSeek', checks: 2 }]);
    expect(response.body.periods.year.checks).toBe(2);
    expect(response.body.periods.all.checks).toBe(3);
    expect(response.body.periods.all.models).toEqual([
      { id: 'deepseek', label: 'DeepSeek', checks: 2 },
      { id: 'qwen', label: 'Qwen 3.7 Plus', checks: 1 },
    ]);
    expect(response.body.journal_since).toBe(lastYear.toISOString());
  });

  it('backfills a live report and keeps the journal after the report expires', async () => {
    const liveAt = new Date().toISOString();
    const liveId = '44444444-4444-4444-8444-444444444444';
    await ctx.repos.reports.insert({
      id: liveId,
      human_id: '359226',
      owner_login: 'env-tl',
      created_at: liveAt,
      payload: payload(liveId, 'env-tl', liveAt, { id: 'qwen', label: 'Qwen 3.7 Plus' }),
    });
    const unnamedId = '55555555-5555-4555-8555-555555555555';
    await ctx.repos.reports.insert({
      id: unnamedId,
      human_id: '359226',
      owner_login: 'env-tl',
      created_at: liveAt,
      payload: payload(unnamedId, 'env-tl', liveAt),
    });

    const expiredAt = new Date();
    expiredAt.setMonth(expiredAt.getMonth() - 4);
    const expiredId = '66666666-6666-4666-8666-666666666666';
    await ctx.repos.reports.insert({
      id: expiredId,
      human_id: '359226',
      owner_login: 'env-tl',
      created_at: expiredAt.toISOString(),
      payload: payload(expiredId, 'env-tl', expiredAt.toISOString(), { id: 'deepseek', label: 'DeepSeek' }),
    });
    const stats = ctx.repos.checkStats as MemoryCheckStatsRepo;
    await stats.insert({
      id: '77777777-7777-4777-8777-777777777777',
      created_at: expiredAt.toISOString(),
      owner_login: 'env-tl',
      ai_profile_id: 'deepseek',
      ai_profile_label: 'DeepSeek',
    });

    const response = await request(ctx.app.getHttpServer()).get('/admin/check-stats').set('x-session-id', tl);
    expect(response.status).toBe(200);
    expect(response.body.periods.all.checks).toBe(3);
    expect(response.body.periods.all.models).toEqual(
      expect.arrayContaining([
        { id: 'qwen', label: 'Qwen 3.7 Plus', checks: 1 },
        { id: '', label: 'не указана', checks: 1 },
        { id: 'deepseek', label: 'DeepSeek', checks: 1 },
      ]),
    );
    expect(response.body.periods.all.models).toHaveLength(3);
    const surviving = await ctx.repos.reports.listSurviving(new Date());
    expect(surviving.map((row) => row.id).sort()).toEqual([liveId, unnamedId].sort());
    expect((await stats.list()).some((row) => row.id === '77777777-7777-4777-8777-777777777777')).toBe(true);
  });
});
