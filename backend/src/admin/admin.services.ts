import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  CatalogQuery,
  CatalogQueryValidationError,
  effectiveCatalogQuery,
  parseCatalogQuery,
} from '../catalog/catalog-query';
import { CATALOG_QUERY_REPO, CHECK_STATS_REPO, COSTS_REPO, RULES_REPO } from '../tokens';
import { CatalogQueryRepo, CheckStatsRepo, CostsRepo, RulesRepo } from '../storage/repos';
import { AdminRules, cloneRules, defaultRules, mergeRules, RulesValidationError } from '../rules/rules';
import { aggregateCheckStats, CheckStatsReport, statsProfileFromPayload } from './check-stats';
import { ReportPayload } from '../reports/report.types';

@Injectable()
export class RulesService {
  constructor(@Inject(RULES_REPO) private readonly rules: RulesRepo) {}

  async current(): Promise<AdminRules> {
    const stored = await this.rules.get();
    return cloneRules(stored ?? defaultRules());
  }

  async replace(body: unknown): Promise<AdminRules> {
    const current = await this.current();
    try {
      const next = mergeRules(current, body);
      await this.rules.set(next);
      return cloneRules(next);
    } catch (error) {
      if (error instanceof RulesValidationError) {
        throw new BadRequestException({ error: error.message });
      }
      throw error;
    }
  }
}

@Injectable()
export class CatalogQueryService {
  constructor(@Inject(CATALOG_QUERY_REPO) private readonly queries: CatalogQueryRepo) {}

  async current(): Promise<CatalogQuery> {
    return effectiveCatalogQuery(await this.queries.get());
  }

  async replace(body: unknown): Promise<CatalogQuery> {
    try {
      const next = parseCatalogQuery(body);
      await this.queries.set(next);
      return effectiveCatalogQuery(next);
    } catch (error) {
      if (error instanceof CatalogQueryValidationError) {
        throw new BadRequestException({ error: 'invalid_catalog_query', message: error.message });
      }
      throw error;
    }
  }
}

@Injectable()
export class CostsService {
  constructor(@Inject(COSTS_REPO) private readonly costs: CostsRepo) {}

  async report(): Promise<{ usage_reported: false } | { usage_reported: true; provider_usage: Record<string, unknown>[] }> {
    const entries = await this.costs.list();
    if (entries.length === 0) return { usage_reported: false };
    return { usage_reported: true, provider_usage: entries.map((entry) => ({ ...entry.provider_usage })) };
  }

  async record(usage: Record<string, unknown> | null | undefined): Promise<void> {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
    await this.costs.insert({ provider_usage: { ...usage }, recorded_at: new Date().toISOString() });
  }
}

@Injectable()
export class CheckStatsService {
  constructor(@Inject(CHECK_STATS_REPO) private readonly stats: CheckStatsRepo) {}

  async recordSavedReport(input: {
    id: string;
    created_at: string;
    owner_login: string;
    payload: ReportPayload;
  }): Promise<void> {
    const profile = statsProfileFromPayload(input.payload);
    await this.stats.insert({
      id: input.id,
      created_at: input.created_at,
      owner_login: input.owner_login,
      ai_profile_id: profile.id,
      ai_profile_label: profile.label,
    });
  }

  async report(now = new Date()): Promise<CheckStatsReport> {
    await this.stats.backfillFromReports(now);
    return aggregateCheckStats(await this.stats.list(), now);
  }
}
