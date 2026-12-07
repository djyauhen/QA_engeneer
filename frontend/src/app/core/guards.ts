import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { ROLE_TL } from './models';
import { SessionStore } from './session.store';

export const authGuard: CanActivateFn = () => {
  const session = inject(SessionStore);
  const router = inject(Router);
  // A duplicated tab is a new document: the session id is already copied, the role may still be empty.
  // Treating a missing role as logout sent that tab to /login before GET /session returned.
  if (session.sessionId()) return true;
  return router.createUrlTree(['/login']);
};

export const tlGuard: CanActivateFn = () => {
  const session = inject(SessionStore);
  const router = inject(Router);
  if (session.role() === ROLE_TL) return true;
  return router.createUrlTree(['/launch']);
};
