import fs from 'fs';
import path from 'path';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig } from '../config';
import { APP_CONFIG } from '../tokens';

@Injectable()
export class WorkdirService {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  directory(checkId: string): string {
    const dir = this.checkDirectory(checkId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  listCheckIds(): string[] {
    const root = path.join(this.config.workDir, 'checks');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory() || !isCheckDirName(entry.name)) return [];
      return [entry.name];
    });
  }

  /** Directory mtime in epoch ms. Null when the check directory is absent. */
  mtimeMs(checkId: string): number | null {
    if (!isCheckDirName(checkId)) return null;
    const dir = this.checkDirectory(checkId);
    if (!fs.existsSync(dir)) return null;
    return fs.statSync(dir).mtimeMs;
  }

  remove(checkId: string): void {
    if (!isCheckDirName(checkId)) return;
    fs.rmSync(this.checkDirectory(checkId), { recursive: true, force: true });
  }

  private checkDirectory(checkId: string): string {
    return path.join(this.config.workDir, 'checks', checkId);
  }
}

function isCheckDirName(checkId: string): boolean {
  return checkId.length > 0 && checkId.length <= 200 && !checkId.includes('/') && !checkId.includes('\\') && checkId !== '.' && checkId !== '..';
}
