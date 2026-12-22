import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { CatalogQueryService, CheckStatsService, CostsService, RulesService } from './admin.services';

@Module({
  controllers: [AdminController],
  providers: [RulesService, CostsService, CatalogQueryService, CheckStatsService],
  exports: [RulesService, CostsService, CheckStatsService],
})
export class AdminModule {}
