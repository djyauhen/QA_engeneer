export const SESSION_ID_KEY = 'qa.session';
export const SESSION_LOGIN_KEY = 'qa.login';
export const SESSION_CHECK_KEY = 'qa.check';
export const SESSION_ROLE_KEY = 'qa.role';

export function readBrowserStorage(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeBrowserStorage(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* Session still lives in memory for this tab. */
  }
}

export function removeBrowserStorage(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** Role is honored only together with a session id, so a leftover role cannot open the shell. */
export function parseStoredRole(sessionId: string | null, role: string | null): 'ТЛ' | 'QA' | null {
  if (!sessionId) return null;
  if (role === 'ТЛ' || role === 'QA') return role;
  return null;
}

export function storedRole(): 'ТЛ' | 'QA' | null {
  return parseStoredRole(readBrowserStorage(SESSION_ID_KEY), readBrowserStorage(SESSION_ROLE_KEY));
}

/**
 * A duplicated tab is a new document. The router can leave that URL for /login or /launch
 * before the copied session is applied. Return the address to open again, or null to stay.
 */
export function restoreDuplicatedLocation(landedUrl: string, initialUrl: string): string | null {
  const landed = pathOf(landedUrl);
  const wanted = pathOf(initialUrl);
  if (wanted === '/login' || wanted === '/') return null;
  if (landed === wanted) return null;
  if (landed === '/login' || landed === '/' || landed === '/launch') return initialUrl;
  return null;
}

function pathOf(url: string): string {
  const path = url.split(/[?#]/)[0] || '/';
  if (path.length > 1 && path.endsWith('/')) return path.slice(0, -1);
  return path;
}
