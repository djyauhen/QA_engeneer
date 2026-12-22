import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { CatalogModule } from '../catalog/catalog.module';
import { KeitaroModule } from '../keitaro/keitaro.module';
import { WorkdirCleanup } from '../files/workdir.cleanup';
import { WorkdirService } from '../files/workdir.service';
import { PreviewService } from '../stand/preview.service';
import { CheckStore } from './check.store';
import { ChecksController } from './checks.controller';
import { ChecksService } from './checks.service';
import { CheckOrchestrator } from './orchestrator';

@Module({
  imports: [CatalogModule, KeitaroModule, AdminModule],
  controllers: [ChecksController],
  providers: [CheckStore, WorkdirService, WorkdirCleanup, PreviewService, CheckOrchestrator, ChecksService],
  exports: [CheckStore, PreviewService, ChecksService],
})
export class ChecksModule {}
