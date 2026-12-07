import { Injectable, signal } from '@angular/core';
import { Role } from './models';
import {
  parseStoredRole,
  readBrowserStorage,
  removeBrowserStorage,
  SESSION_CHECK_KEY,
  SESSION_ID_KEY,
  SESSION_LOGIN_KEY,
  SESSION_ROLE_KEY,
  writeBrowserStorage,
} from './session-persist';

@Injectable({ providedIn: 'root' })
export class SessionStore {
  readonly role = signal<Role | null>(null);
  readonly sessionId = signal<string | null>(null);
  readonly login = signal<string | null>(null);
  readonly lastCheckId = signal<string | null>(null);

  constructor() {
    this.reloadFromStorage();
  }

  /**
   * Fill empty in-memory session from this tab's sessionStorage.
   * A duplicated tab receives a copy; it can land a moment after the first read.
   */
  reloadFromStorage(): void {
    if (!this.sessionId()) {
      const sessionId = readBrowserStorage(SESSION_ID_KEY);
      this.sessionId.set(sessionId);
      this.login.set(readBrowserStorage(SESSION_LOGIN_KEY));
      this.lastCheckId.set(readBrowserStorage(SESSION_CHECK_KEY));
      this.role.set(parseStoredRole(sessionId, readBrowserStorage(SESSION_ROLE_KEY)));
      return;
    }
    if (!this.role()) {
      this.role.set(parseStoredRole(this.sessionId(), readBrowserStorage(SESSION_ROLE_KEY)));
    }
  }

  establish(sessionId: string, role: Role, login: string): void {
    this.sessionId.set(sessionId);
    this.login.set(login);
    this.setRole(role);
    writeBrowserStorage(SESSION_ID_KEY, sessionId);
    writeBrowserStorage(SESSION_LOGIN_KEY, login);
  }

  setRole(role: Role): void {
    this.role.set(role);
    writeBrowserStorage(SESSION_ROLE_KEY, role);
  }

  rememberCheck(checkId: string): void {
    this.lastCheckId.set(checkId);
    writeBrowserStorage(SESSION_CHECK_KEY, checkId);
  }

  clear(): void {
    this.role.set(null);
    this.sessionId.set(null);
    this.login.set(null);
    this.lastCheckId.set(null);
    removeBrowserStorage(SESSION_ID_KEY);
    removeBrowserStorage(SESSION_LOGIN_KEY);
    removeBrowserStorage(SESSION_CHECK_KEY);
    removeBrowserStorage(SESSION_ROLE_KEY);
  }
}
