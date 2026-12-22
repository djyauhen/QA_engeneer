import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/guards';
import { KeitaroCatalogService } from './catalog.service';

@Controller('keitaro/catalog')
@UseGuards(SessionGuard)
export class KeitaroCatalogController {
  constructor(private readonly catalog: KeitaroCatalogService) {}

  @Get()
  list() {
    return this.catalog.screen();
  }

  @Post('refresh')
  @HttpCode(200)
  refresh() {
    return this.catalog.refresh();
  }
}
