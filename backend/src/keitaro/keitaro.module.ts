import { Module } from '@nestjs/common';
import { KeitaroCatalogController } from './catalog.controller';
import { KeitaroCatalogScheduler } from './catalog.scheduler';
import { KeitaroCatalogService } from './catalog.service';

@Module({
  controllers: [KeitaroCatalogController],
  providers: [KeitaroCatalogService, KeitaroCatalogScheduler],
  exports: [KeitaroCatalogService],
})
export class KeitaroModule {}
