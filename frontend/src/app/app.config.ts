import { ApplicationConfig, inject, Injector, provideAppInitializer, provideBrowserGlobalErrorListeners, provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { provideRouter, Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { buildRoutes, routes } from './app.routes';
import { APPLY_ROUTES } from './core/apply-routes';
import { ApiService } from './core/api.service';
import { sessionInterceptor } from './core/session.interceptor';
import { shouldClearSession } from './core/format';
import { Role } from './core/models';
import { restoreDuplicatedLocation } from './core/session-persist';
import { SessionStore } from './core/session.store';

/** Captured when this module loads, before the router can replace the duplicated URL. */
const initialLocation = captureInitialLocation();

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    provideHttpClient(withInterceptors([sessionInterceptor])),
    provideRouter(routes),
    {
      provide: APPLY_ROUTES,
      useFactory: () => {
        const router = inject(Router);
        return (role: Role | null) => router.resetConfig(buildRoutes(role));
      },
    },
    provideAppInitializer(() => {
      const injector = inject(Injector);
      const store = inject(SessionStore);
      // Read the copied session before the first guarded navigation. A duplicate is a new
      // document: the id is in sessionStorage, but the role used to exist only in memory.
      return waitForCopiedSession(store).then(() => {
        const api = injector.get(ApiService);
        const apply = injector.get(APPLY_ROUTES);
        const router = injector.get(Router);
        return firstValueFrom(api.currentSession())
          .then((response) => {
            store.setRole(response.role);
            apply(response.role);
            keepDuplicatedLocation(router, initialLocation);
          })
          .catch((error: unknown) => {
            const status = error instanceof HttpErrorResponse ? error.status : undefined;
            if (!shouldClearSession(status)) return;
            if (store.sessionId()) {
              store.clear();
              apply(null);
            }
          });
      });
    }),
  ],
};

function captureInitialLocation(): string {
  try {
    return `${location.pathname}${location.search}${location.hash}` || '/';
  } catch {
    return '/';
  }
}

function keepDuplicatedLocation(router: Router, initial: string): void {
  const sendBack = () => {
    const back = restoreDuplicatedLocation(router.url, initial);
    if (back) void router.navigateByUrl(back);
  };
  sendBack();
  // The guard redirect to /login can finish after this probe. Check once more.
  setTimeout(sendBack, 0);
}

function waitForCopiedSession(store: SessionStore): Promise<void> {
  store.reloadFromStorage();
  if (store.sessionId()) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(() => {
      store.reloadFromStorage();
      resolve();
    }, 0);
  });
}
