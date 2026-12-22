import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { AiProfilesService } from '../ai/ai-profiles.service';
import { SessionUser } from '../config';
import { CatalogService } from '../catalog/catalog.service';
import { CatalogCard, toChoiceRow } from '../catalog/map-row';
import { KeitaroCatalogService } from '../keitaro/catalog.service';
import { KeitaroCard, KeitaroKind, keitaroUuid } from '../keitaro/map';
import { AiProfileRef } from '../reports/report.types';
import { ACTIVE_CHECKS_REPO, FORBIDDEN_BODY } from '../tokens';
import { ActiveChecksRepo } from '../storage/repos';
import { CheckRecord } from './check.record';
import { CheckStore } from './check.store';
import { CheckOrchestrator } from './orchestrator';
import { leaseDeadline } from './check.store';
import { recordFromSnapshot, viewFromRecord, viewFromSnapshot } from './snapshot';

@Injectable()
export class ChecksService implements OnModuleInit {
  constructor(
    private readonly catalog: CatalogService,
    private readonly keitaroCatalog: KeitaroCatalogService,
    private readonly store: CheckStore,
    private readonly orchestrator: CheckOrchestrator,
    private readonly profiles: AiProfilesService,
    @Inject(ACTIVE_CHECKS_REPO) private readonly active: ActiveChecksRepo,
  ) {}

  onModuleInit(): void {
    this.store.setContinueListener((check) => {
      check.finished = this.orchestrator.run(check);
    });
  }

  async start(user: SessionUser, body: unknown): Promise<{ check_id: string }> {
    const input = parseStart(body);
    const profile = this.profiles.choose(input.ai_profile);
    if (input.source === 'keitaro') return this.startKeitaro(user, input, profile);
    const resolved = await this.catalog.resolve(input.human_id, input.uuid);
    if (resolved.kind === 'collision') {
      throw new ConflictException({
        error: 'collision',
        message: 'Несколько строк с одним human_id. Скачивание не начато.',
        rows: resolved.rows.map(toChoiceRow),
      });
    }
    if (resolved.kind === 'not_found') {
      throw new NotFoundException({
        error: 'not_found',
        message: 'Ленд не найден среди последних 300. Скачивание не начато.',
      });
    }
    if (resolved.kind === 'pair_not_found') {
      throw new NotFoundException({
        error: 'pair_not_found',
        message: 'Пара human_id и uuid не найдена в кэше. Скачивание не начато.',
      });
    }
    const check = new CheckRecord(user.login, user.role, resolved.card);
    check.aiProfile = profile;
    const previous = await this.active.listByOwner(user.login);
    if (previous.length > 0) check.replaced_previous_stand = true;
    check.step('catalog', 'done');
    this.store.add(check);
    await this.store.flushed(check.id);
    check.finished = this.orchestrator.run(check);
    return { check_id: check.id };
  }

  private async startKeitaro(
    user: SessionUser,
    input: StartInput,
    profile: AiProfileRef,
  ): Promise<{ check_id: string }> {
    if (!input.keitaroKind || input.keitaroId == null) {
      throw new BadRequestException({ error: 'Некорректный запрос' });
    }
    const resolved = await this.keitaroCatalog.resolve(input.keitaroKind, input.keitaroId);
    if (resolved.kind === 'not_found') {
      throw new NotFoundException({
        error: 'not_found',
        message: 'Запись не найдена в каталоге Кейтаро. Скачивание не начато.',
      });
    }
    const check = new CheckRecord(user.login, user.role, cardFromKeitaro(resolved.card));
    check.keitaro = {
      kind: resolved.card.kind,
      id: resolved.card.id,
      action_type: resolved.card.action_type,
      action_payload: resolved.card.action_payload,
      entity_type: resolved.card.entity_type,
    };
    check.aiProfile = profile;
    const previous = await this.active.listByOwner(user.login);
    if (previous.length > 0) check.replaced_previous_stand = true;
    check.step('catalog', 'done');
    this.store.add(check);
    await this.store.flushed(check.id);
    check.finished = this.orchestrator.run(check);
    return { check_id: check.id };
  }

  async view(user: SessionUser, id: string): Promise<Record<string, unknown>> {
    const existing = this.store.get(id);
    if (existing && existing.ownerLogin !== user.login) throw new ForbiddenException(FORBIDDEN_BODY);
    if (!existing) await this.adoptOrphan(user, id);
    const local = this.store.get(id);
    if (local) return viewFromRecord(local);
    const row = await this.stored(user, id);
    return viewFromSnapshot(id, row.payload);
  }

  async decide(user: SessionUser, id: string, body: unknown): Promise<{ decision: 'allow' | 'deny' }> {
    const local = this.localOwned(user, id);
    if (local) {
      this.assertWaiting(local.state('ai_gate') === 'waiting_user');
      const decision = parseDecision(body);
      local.armClearPending();
      local.queueDecision(decision);
      local.resumeArmed = false;
      local.submit(decision);
      this.store.requestContinue(local);
      return { decision };
    }
    const row = await this.stored(user, id);
    const gate = row.payload.steps.find((step) => step.name === 'ai_gate')?.state;
    this.assertWaiting(gate === 'waiting_user');
    const decision = parseDecision(body);
    await this.active.patchDecision(id, decision);
    await this.claimAndResume(id, row.owner_login, decision);
    return { decision };
  }

  async allowStand(user: SessionUser, id: string, body: unknown): Promise<{ actions_allowed: true }> {
    const local = this.localOwned(user, id);
    if (local) {
      this.assertAllow(body);
      if (!local.standReady) {
        throw new ConflictException({ error: 'stand_not_ready', message: 'Стенд ещё не готов' });
      }
      local.actionsAllowed = true;
      return { actions_allowed: true };
    }
    const row = await this.stored(user, id);
    this.assertAllow(body);
    if (!row.payload.standReady) {
      throw new ConflictException({ error: 'stand_not_ready', message: 'Стенд ещё не готов' });
    }
    await this.active.patchActionsAllowed(id);
    return { actions_allowed: true };
  }

  private async adoptOrphan(user: SessionUser, id: string): Promise<void> {
    const row = await this.active.get(id);
    if (!row) return;
    if (row.owner_login !== user.login) throw new ForbiddenException(FORBIDDEN_BODY);
    if (row.payload.reportSaved || row.payload.aborted) return;
    const gate = row.payload.steps.find((step) => step.name === 'ai_gate');
    const decision = row.payload.pendingDecision;
    const waiting = gate?.state === 'waiting_user' && (decision === 'allow' || decision === 'deny');
    const active = row.payload.steps.some((step) => step.state === 'running' || step.state === 'retrying');
    if (!waiting && !active) return;
    await this.claimAndResume(id, row.owner_login, waiting ? decision ?? undefined : undefined);
  }

  private async claimAndResume(id: string, ownerLogin: string, decision?: 'allow' | 'deny'): Promise<void> {
    if (this.store.get(id)) return;
    const claimed = await this.active.tryClaim(id, this.store.leaseOwner, leaseDeadline());
    if (!claimed) return;
    const fresh = await this.active.get(id);
    if (!fresh || fresh.owner_login !== ownerLogin) {
      await this.active.releaseLease(id, this.store.leaseOwner);
      return;
    }
    const check = recordFromSnapshot(id, fresh.payload);
    if (decision) {
      check.armClearPending();
      check.queueDecision(decision);
    }
    this.store.attachAdopted(check);
    this.store.requestContinue(check);
  }

  private localOwned(user: SessionUser, id: string): CheckRecord | null {
    const check = this.store.get(id);
    if (!check) return null;
    if (check.ownerLogin !== user.login) throw new ForbiddenException(FORBIDDEN_BODY);
    return check;
  }

  private async stored(user: SessionUser, id: string) {
    const row = await this.active.get(id);
    if (!row) throw new NotFoundException({ error: 'not_found' });
    if (row.owner_login !== user.login) throw new ForbiddenException(FORBIDDEN_BODY);
    return row;
  }

  private assertWaiting(waiting: boolean): void {
    if (waiting) return;
    throw new ConflictException({
      error: 'ai_decision_not_accepted',
      message: 'Решение по ИИ принимается только когда статика уже есть, в ней есть failed, а ИИ ещё не стартовал',
    });
  }

  private assertAllow(body: unknown): void {
    if (!body || typeof body !== 'object' || (body as { decision?: unknown }).decision !== 'allow') {
      throw new BadRequestException({ error: 'Некорректный запрос' });
    }
  }
}

interface StartInput {
  source: 'aio' | 'keitaro';
  human_id: string;
  uuid?: string;
  ai_profile?: string;
  keitaroKind?: KeitaroKind;
  keitaroId?: number;
}

function cardFromKeitaro(card: KeitaroCard): CatalogCard {
  return {
    uuid: keitaroUuid(card.kind, card.id),
    human_id: card.human_id,
    name: card.name,
    created_at: card.created_at,
    countries: [...card.countries],
    languages: [],
    lander_type_name: card.entity_type,
    status: card.state,
    preview_image: '',
    mvt_settings: '',
    owner: null,
    folder: null,
    shares: null,
    updated_at: '',
  };
}

function parseStart(body: unknown): StartInput {
  if (!body || typeof body !== 'object') throw new BadRequestException({ error: 'Некорректный запрос' });
  const record = body as Record<string, unknown>;
  if (record.source === 'keitaro') {
    const kind = record.kind;
    const id = typeof record.id === 'number' ? record.id : Number(record.id);
    if ((kind !== 'landing' && kind !== 'offer') || !Number.isInteger(id) || id <= 0) {
      throw new BadRequestException({ error: 'Некорректный запрос' });
    }
    return {
      source: 'keitaro',
      human_id: '',
      ai_profile: optionalProfile(record),
      keitaroKind: kind,
      keitaroId: id,
    };
  }
  if (typeof record.human_id !== 'string' || !record.human_id) {
    throw new BadRequestException({ error: 'Некорректный запрос' });
  }
  if (record.uuid != null && (typeof record.uuid !== 'string' || !record.uuid)) {
    throw new BadRequestException({ error: 'Некорректный запрос' });
  }
  return {
    source: 'aio',
    human_id: record.human_id,
    uuid: typeof record.uuid === 'string' ? record.uuid : undefined,
    ai_profile: optionalProfile(record),
  };
}

function optionalProfile(record: Record<string, unknown>): string | undefined {
  if (!('ai_profile' in record) || record.ai_profile == null) return undefined;
  if (typeof record.ai_profile !== 'string' || !record.ai_profile) {
    throw new BadRequestException({ error: 'Некорректный запрос' });
  }
  return record.ai_profile;
}

function parseDecision(body: unknown): 'allow' | 'deny' {
  if (!body || typeof body !== 'object') throw new BadRequestException({ error: 'Некорректный запрос' });
  const decision = (body as { decision?: unknown }).decision;
  if (decision !== 'allow' && decision !== 'deny') {
    throw new BadRequestException({ error: 'Некорректный запрос' });
  }
  return decision;
}
