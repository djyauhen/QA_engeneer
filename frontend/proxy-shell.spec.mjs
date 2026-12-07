import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const { shouldServeSpaShell } = createRequire(import.meta.url)('./proxy-shell.cjs');

const documentAccept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const xhrAccept = 'application/json, text/plain, */*';

describe('shouldServeSpaShell', () => {
  it('serves the Angular shell for a duplicated report or check page', () => {
    assert.equal(shouldServeSpaShell('/reports', documentAccept, 'document'), true);
    assert.equal(shouldServeSpaShell('/reports/abc/compare?x=1', documentAccept, 'document'), true);
    assert.equal(shouldServeSpaShell('/checks/abc/stand', documentAccept, 'document'), true);
    assert.equal(shouldServeSpaShell('/session', documentAccept, ''), true);
  });

  it('keeps API calls and the landing preview on the backend', () => {
    assert.equal(shouldServeSpaShell('/reports', xhrAccept, 'empty'), false);
    assert.equal(shouldServeSpaShell('/checks/abc', xhrAccept, ''), false);
    assert.equal(shouldServeSpaShell('/preview/abc/index.html', documentAccept, 'document'), false);
    assert.equal(shouldServeSpaShell('/preview/abc/index.html', documentAccept, 'iframe'), false);
  });
});
