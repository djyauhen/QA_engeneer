import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AppConfig, secretList } from '../config';
import { redactSecrets } from '../redact';
import { APP_CONFIG, CATALOG_REFRESH_MS } from '../tokens';
import { KeitaroCatalogService } from './catalog.service';

@Injectable()
export class KeitaroCatalogScheduler implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private readonly logger = new Logger(KeitaroCatalogScheduler.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly catalog: KeitaroCatalogService,
  ) {}

  onModuleInit(): void {
    if (!this.config.catalogAutoRefresh || !this.config.ktApiKey) return;
    void this.catalog.refresh().catch((error: unknown) => this.logFailure(error));
    this.timer = setInterval(() => {
      void this.catalog.refresh().catch((error: unknown) => this.logFailure(error));
    }, CATALOG_REFRESH_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private logFailure(error: unknown): void {
    const text = error instanceof Error ? error.message : 'keitaro catalog refresh failed';
    this.logger.warn(redactSecrets(text, secretList(this.config)));
  }
}
