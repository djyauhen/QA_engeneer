import fs from 'fs';
import os from 'os';
import path from 'path';
import { AppConfig } from '../src/config';
import { WorkdirCleanup } from '../src/files/workdir.cleanup';
import { WorkdirService } from '../src/files/workdir.service';
import { ActiveCheckSnapshot, ActiveChecksRepo } from '../src/storage/repos';
import { WORKDIR_KEEP_MS } from '../src/tokens';

describe('workdir cleanup', () => {
  it('removes old unpacked directories and leaves the database rows alone', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-clean-'));
    const work = new WorkdirService({ workDir } as AppConfig);
    const saved = new Map<string, boolean>();
    const active = {
      async get(id: string) {
        if (!saved.has(id)) return null;
        return { owner_login: 'qa', payload: { reportSaved: saved.get(id) } as ActiveCheckSnapshot };
      },
    } as ActiveChecksRepo;
    const cleanup = new WorkdirCleanup(work, active);
    const now = new Date('2026-12-18T12:00:00.000Z');
    const old = (now.getTime() - WORKDIR_KEEP_MS - 60_000) / 1000;
    const fresh = now.getTime() / 1000;

    writeAged(work, 'finished', old);
    saved.set('finished', true);
    writeAged(work, 'running', old);
    saved.set('running', false);
    writeAged(work, 'orphan', old);
    writeAged(work, 'recent', fresh);
    saved.set('recent', true);

    await expect(cleanup.sweep(now)).resolves.toBe(2);
    expect(fs.existsSync(path.join(workDir, 'checks', 'finished'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'checks', 'orphan'))).toBe(false);
    expect(fs.existsSync(path.join(workDir, 'checks', 'running', 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(workDir, 'checks', 'recent', 'keep.txt'))).toBe(true);
    expect(saved.get('finished')).toBe(true);
    fs.rmSync(workDir, { recursive: true, force: true });
  });
});

function writeAged(work: WorkdirService, id: string, seconds: number): void {
  const dir = work.directory(id);
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  fs.utimesSync(dir, seconds, seconds);
}
