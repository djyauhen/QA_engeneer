import { BadGatewayException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AppConfig } from '../config';
import { KEITARO_CATALOG_REPO, APP_CONFIG } from '../tokens';
import { KeitaroCatalogRepo } from '../storage/repos';
import { KeitaroClient, KeitaroError } from './keitaro.client';
import {
  KeitaroCard,
  KeitaroKind,
  KeitaroScreenItem,
  mapLanding,
  mapOffer,
  sortKeitaroByIdDesc,
  toKeitaroScreenItem,
} from './map';

export interface KeitaroCatalogScreen {
  items: KeitaroScreenItem[];
  refreshed_at: string | null;
}

export type KeitaroResolve =
  | { kind: 'ok'; card: KeitaroCard }
  | { kind: 'not_found' };

@Injectable()
export class KeitaroCatalogService {
  private inflight: Promise<void> | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(KEITARO_CATALOG_REPO) private readonly catalog: KeitaroCatalogRepo,
    @Inject(KeitaroClient) private readonly keitaro: KeitaroClient,
  ) {}

  configured(): boolean {
    return this.config.ktApiKey.length > 0;
  }

  async screen(): Promise<KeitaroCatalogScreen> {
    this.assertConfigured();
    const rows = sortKeitaroByIdDesc(await this.catalog.load());
    return {
      items: rows.map(toKeitaroScreenItem),
      refreshed_at: await this.catalog.refreshedAt(),
    };
  }

  async refresh(): Promise<KeitaroCatalogScreen> {
    this.assertConfigured();
    if (!this.inflight) {
      this.inflight = this.fetchAndStore().finally(() => {
        this.inflight = null;
      });
    }
    await this.inflight;
    return this.screen();
  }

  async resolve(kind: KeitaroKind, id: number): Promise<KeitaroResolve> {
    this.assertConfigured();
    const hit = async (): Promise<KeitaroCard | undefined> =>
      (await this.catalog.load()).find((row) => row.kind === kind && row.id === id);
    let found = await hit();
    if (!found) {
      await this.refresh();
      found = await hit();
    }
    return found ? { kind: 'ok', card: found } : { kind: 'not_found' };
  }

  private assertConfigured(): void {
    if (this.configured()) return;
    throw new ServiceUnavailableException({
      error: 'keitaro_unconfigured',
      message: 'Ключ Кейтаро не задан',
    });
  }

  private async fetchAndStore(): Promise<void> {
    try {
      const [landings, offers] = await Promise.all([this.keitaro.listLandings(), this.keitaro.listOffers()]);
      const cards: KeitaroCard[] = [];
      for (const row of landings) {
        const card = mapLanding(row);
        if (card) cards.push(card);
      }
      for (const row of offers) {
        const card = mapOffer(row);
        if (card) cards.push(card);
      }
      await this.catalog.save(cards);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      const message = error instanceof KeitaroError ? error.message : 'Не удалось обновить каталог Кейтаро';
      throw new BadGatewayException({ error: 'keitaro_refresh_failed', message });
    }
  }
}
