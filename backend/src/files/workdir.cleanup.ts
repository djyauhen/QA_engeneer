import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ActiveChecksRepo } from '../storage/repos';
import { ACTIVE_CHECKS_REPO, WORKDIR_KEEP_MS, WORKDIR_SWEEP_MS } from '../tokens';
import { WorkdirService } from './workdir.service';

/**
 * Deletes unpacked check directories only. Reports, catalog rows, and zip
 * bytes in check_archives stay until their own retention.
 */
@Injectable()
export class WorkdirCleanup implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private readonly logger = new Logger(WorkdirCleanup.name);

  constructor(
    private readonly workdir: WorkdirService,
    @Inject(ACTIVE_CHECKS_REPO) private readonly active: ActiveChecksRepo,
  ) {}

  onModuleInit(): void {
    void this.sweep().catch((error: unknown) => this.logFailure(error));
    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => this.logFailure(error));
    }, WORKDIR_SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(now = new Date()): Promise<number> {
    const cutoff = now.getTime() - WORKDIR_KEEP_MS;
    let removed = 0;
    for (const id of this.workdir.listCheckIds()) {
      const stamped = this.workdir.mtimeMs(id);
      if (stamped === null || stamped >= cutoff) continue;
      const row = await this.active.get(id);
      if (row && !row.payload.reportSaved) continue;
      this.workdir.remove(id);
      removed += 1;
    }
    if (removed > 0) this.logger.log(`removed ${removed} unpacked check directories`);
    return removed;
  }

  private logFailure(error: unknown): void {
    const text = error instanceof Error ? error.message : 'workdir sweep failed';
    this.logger.warn(text);
  }
}
