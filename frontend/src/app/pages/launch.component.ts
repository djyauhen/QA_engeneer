import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { pickAiProfileId, readSavedAiProfile, writeSavedAiProfile } from '../core/ai-profile';
import { ApiService } from '../core/api.service';
import { catalogSourceLine, normalizeCatalogQuery } from '../core/catalog-query';
import { errorCode, errorText } from '../core/http-error';
import { formatTimestamp, inputValue, joinList } from '../core/format';
import { ROLE_TL, CATALOG_STATUS_CAPTION, COLLISION_TEXT, EMPTY_CATALOG, EMPTY_SEARCH, NOT_IN_CATALOG, PREVIEW_CAPTION, AiProfileChoice, CatalogItem, CatalogPayload, CatalogQuery } from '../core/models';
import { SessionStore } from '../core/session.store';

@Component({
  selector: 'app-launch',
  template: `
    <h1>Запуск проверки</h1>
    @if (catalogSource()) {
      <p class="meta">
        {{ catalogSource() }}
        @if (refreshedAt()) {
          <br />
          Обновлено {{ formatTimestamp(refreshedAt()) }}
        }
      </p>
    }
    <div class="toolbar">
      <div class="field field-search">
        <label for="search">Поиск</label>
        <input id="search" [value]="query()" (input)="query.set(inputValue($event))" />
      </div>
      @if (session.role() === tl) {
        <button type="button" class="secondary" (click)="refresh()" [disabled]="refreshing()" [attr.aria-busy]="refreshing()">
          Обновить
        </button>
      }
      <div class="spacer"></div>
      <div class="launch-actions">
        <div class="field field-model">
          <label for="ai-profile">Модель</label>
          <select
            id="ai-profile"
            [value]="profileId()"
            [disabled]="profiles().length === 0"
            aria-describedby="model-status"
            (change)="onProfile($event)"
          >
            @for (item of profiles(); track item.id) {
              <option [value]="item.id">{{ item.label }}</option>
            }
          </select>
        </div>
        <div class="field field-human">
          <label for="human-id">human_id</label>
          <input
            id="human-id"
            [value]="humanId()"
            placeholder="human_id"
            aria-describedby="human-hint"
            autocomplete="off"
            (input)="onHumanId($event)"
          />
        </div>
        <button
          type="button"
          class="primary"
          (click)="launch()"
          [disabled]="launching() || !profileId()"
          [attr.aria-busy]="launching()"
        >
          Запустить проверку
        </button>
        <p id="model-status" class="hint">{{ modelStatus() }}</p>
        <p id="human-hint" class="hint">Идентификатор ленда из каталога</p>
      </div>
    </div>

    @if (refreshError()) {
      <p class="alert error" role="alert">{{ refreshError() }}</p>
    }
    @if (notice() === 'collision') {
      <p class="alert error" role="alert">{{ collisionText }}</p>
    }
    @if (notice() === 'missing') {
      <p class="alert error" role="alert">{{ missingText }}</p>
    }
    @if (notice() === 'pair') {
      <p class="alert error" role="alert">{{ pairText() }}</p>
    }
    @if (notice() === 'need') {
      <p class="alert error" role="alert">Выберите строку или введите human_id.</p>
    }
    @if (launchError()) {
      <p class="alert error" role="alert">{{ launchError() }}</p>
    }

    @if (loading()) {
      <p>Загрузка…</p>
    } @else if (catalogLoaded() && items().length === 0) {
      <p class="empty">{{ emptyCatalog }}</p>
    } @else if (catalogLoaded() && filtered().length === 0) {
      <p class="empty">{{ emptySearch }}</p>
    } @else if (catalogLoaded()) {
      <div class="table-scroll">
      <table class="data catalog" aria-label="Каталог лендингов">
        <thead>
          <tr>
            <th class="id">id</th>
            <th class="name">Лендинг</th>
            <th class="created">Создано</th>
          </tr>
        </thead>
        <tbody>
          @for (row of filtered(); track row.uuid; let index = $index) {
            <tr
              class="clickable"
              [id]="'catalog-row-' + row.uuid"
              tabindex="0"
              [class.selected]="selected()?.uuid === row.uuid"
              [attr.aria-selected]="selected()?.uuid === row.uuid"
              (click)="launchRow(row)"
              (keydown)="onRowKey($event, row, index)"
            >
              <td class="mono id">{{ row.human_id }}</td>
              <td class="name">{{ row.name }}</td>
              <td class="created">{{ formatTimestamp(row.created_at) }}</td>
            </tr>
          }
        </tbody>
      </table>
      </div>
    }

    @if (card(); as current) {
      <section class="card preview-card" aria-label="Карточка до скачивания">
        <div class="preview-layout">
          @if (hasPreview(current)) {
            <figure class="preview">
              <img [src]="current.preview_image" alt="" />
              <figcaption>{{ previewCaption }}</figcaption>
            </figure>
          }
          <dl class="facts">
            <div>
              <dt>Название</dt>
              <dd>{{ current.name }}</dd>
            </div>
            <div>
              <dt>human_id</dt>
              <dd class="mono">{{ current.human_id }}</dd>
            </div>
            @if (hasField(current, 'countries')) {
              <div>
                <dt>Страны</dt>
                <dd>{{ joinList(current.countries) }}</dd>
              </div>
            }
            @if (hasField(current, 'languages')) {
              <div>
                <dt>Языки</dt>
                <dd>{{ joinList(current.languages) }}</dd>
              </div>
            }
            @if (hasField(current, 'lander_type_name')) {
              <div>
                <dt>Тип</dt>
                <dd>{{ current.lander_type_name }}</dd>
                <p class="hint">Например, Preland w/ Form</p>
              </div>
            }
            @if (hasField(current, 'status')) {
              <div>
                <dt>Статус в каталоге</dt>
                <dd>{{ current.status }}</dd>
                <p class="hint">{{ statusCaption }}</p>
              </div>
            }
            @if (hasField(current, 'mvt_settings')) {
              <div>
                <dt>Варианты</dt>
                <dd>{{ current.mvt_settings }}</dd>
              </div>
            }
          </dl>
        </div>
      </section>
    }
  `,
})
export class LaunchComponent {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  readonly session = inject(SessionStore);
  readonly tl = ROLE_TL;
  readonly items = signal<CatalogItem[]>([]);
  readonly catalogQuery = signal<CatalogQuery | null>(null);
  readonly refreshedAt = signal<string | null>(null);
  readonly query = signal('');
  readonly humanId = signal('');
  readonly profiles = signal<AiProfileChoice[]>([]);
  readonly profileId = signal('');
  readonly profilesLoaded = signal(false);
  readonly selected = signal<CatalogItem | null>(null);
  readonly loading = signal(true);
  readonly catalogLoaded = signal(false);
  readonly refreshing = signal(false);
  readonly launching = signal(false);
  readonly refreshError = signal('');
  readonly launchError = signal('');
  readonly notice = signal<'' | 'collision' | 'missing' | 'pair' | 'need'>('');
  readonly pairText = signal('');
  readonly blockedHumanId = signal('');
  readonly inputValue = inputValue;
  readonly formatTimestamp = formatTimestamp;
  readonly joinList = joinList;
  readonly collisionText = COLLISION_TEXT;
  readonly missingText = NOT_IN_CATALOG;
  readonly emptyCatalog = EMPTY_CATALOG;
  readonly emptySearch = EMPTY_SEARCH;
  readonly previewCaption = PREVIEW_CAPTION;
  readonly statusCaption = CATALOG_STATUS_CAPTION;

  readonly catalogSource = computed(() => {
    const query = this.catalogQuery();
    return query ? catalogSourceLine(query) : '';
  });

  readonly filtered = computed(() => {
    const query = this.query().trim().toLowerCase();
    const items = this.items();
    if (!query) return items;
    return items.filter(
      (row) => row.human_id.toLowerCase().includes(query) || row.name.toLowerCase().includes(query),
    );
  });

  readonly card = computed(() => {
    const typed = this.humanId();
    if (!typed) return null;
    const matches = this.items().filter((row) => row.human_id === typed);
    if (matches.length === 1) return matches[0];
    const selected = this.selected();
    if (selected && selected.human_id === typed) {
      return matches.find((row) => row.uuid === selected.uuid) ?? null;
    }
    return null;
  });

  constructor() {
    this.load();
    this.loadProfiles();
  }

  modelStatus(): string {
    if (!this.profilesLoaded()) return 'Статус модели: загрузка';
    const selected = this.profiles().find((item) => item.id === this.profileId());
    if (!selected) return 'Статус модели: нет доступной';
    return `Статус модели: ${selected.label}`;
  }

  load(): void {
    this.loading.set(true);
    this.api.catalog().subscribe({
      next: (response) => {
        this.applyCatalog(response);
        this.loading.set(false);
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.refreshError.set(errorText(error, 'Не удалось загрузить каталог.'));
      },
    });
  }

  refresh(): void {
    this.refreshing.set(true);
    this.refreshError.set('');
    this.api.refreshCatalog().subscribe({
      next: (response) => {
        this.applyCatalog(response);
        this.refreshing.set(false);
      },
      error: (error: unknown) => {
        this.refreshing.set(false);
        this.refreshError.set(errorText(error, 'Не удалось обновить каталог'));
      },
    });
  }

  select(row: CatalogItem): void {
    this.selected.set(row);
    this.humanId.set(row.human_id);
    this.notice.set('');
  }

  launchRow(row: CatalogItem): void {
    if (this.launching()) return;
    this.launchError.set('');
    this.select(row);
    if (!this.profileId()) {
      this.launchError.set('Нет доступной модели');
      return;
    }
    this.post({ human_id: row.human_id, uuid: row.uuid });
  }

  onProfile(event: Event): void {
    const value = inputValue(event);
    if (!this.profiles().some((item) => item.id === value)) return;
    this.profileId.set(value);
    writeSavedAiProfile(value);
  }

  onHumanId(event: Event): void {
    const value = inputValue(event);
    this.humanId.set(value);
    const selected = this.selected();
    if (selected && selected.human_id !== value) this.selected.set(null);
  }

  onRowKey(event: KeyboardEvent, row: CatalogItem, index: number): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.launchRow(row);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const rows = this.filtered();
    const nextIndex = event.key === 'ArrowDown' ? Math.min(index + 1, rows.length - 1) : Math.max(index - 1, 0);
    const next = rows[nextIndex];
    if (!next) return;
    this.select(next);
    queueMicrotask(() => document.getElementById(`catalog-row-${next.uuid}`)?.focus());
  }

  launch(): void {
    if (!this.profileId()) {
      this.launchError.set('Нет доступной модели');
      return;
    }
    const typed = this.humanId();
    const selected = this.selected();
    this.launchError.set('');
    this.notice.set('');
    const current = this.card();
    if (typed.length > 0 && current && current.human_id === typed) {
      this.post({ human_id: current.human_id, uuid: current.uuid });
      return;
    }
    if (typed.length > 0) {
      const matches = this.items().filter((row) => row.human_id === typed);
      if (matches.length > 1) {
        this.blockedHumanId.set(typed);
        this.notice.set('collision');
        return;
      }
      if (matches.length === 1) {
        this.post({ human_id: matches[0].human_id, uuid: matches[0].uuid });
        return;
      }
      if (this.blockedHumanId() === typed) {
        this.notice.set('collision');
        return;
      }
      this.post({ human_id: typed });
      return;
    }
    if (selected) {
      this.post({ human_id: selected.human_id, uuid: selected.uuid });
      return;
    }
    this.notice.set('need');
  }

  hasField(row: CatalogItem, key: 'countries' | 'languages' | 'lander_type_name' | 'status' | 'mvt_settings'): boolean {
    return Object.prototype.hasOwnProperty.call(row, key);
  }

  hasPreview(row: CatalogItem): boolean {
    return typeof row.preview_image === 'string' && row.preview_image.length > 0;
  }

  private applyCatalog(response: Partial<CatalogPayload>): void {
    const items = response.items ?? [];
    this.items.set(items);
    const selected = this.selected();
    const fresh = selected ? (items.find((row) => row.uuid === selected.uuid) ?? null) : null;
    if (fresh) {
      this.selected.set(fresh);
      this.humanId.set(fresh.human_id);
    } else if (this.humanId()) {
      const matches = items.filter((row) => row.human_id === this.humanId());
      this.selected.set(matches.length === 1 ? matches[0] : null);
    } else {
      this.selected.set(null);
    }
    this.catalogLoaded.set(true);
    this.catalogQuery.set(normalizeCatalogQuery(response.query));
    const refreshed = response.refreshed_at;
    this.refreshedAt.set(typeof refreshed === 'string' && refreshed.length > 0 ? refreshed : null);
  }

  private loadProfiles(): void {
    this.api.aiProfiles().subscribe({
      next: (response) => this.applyProfiles(response.profiles ?? []),
      error: () => this.applyProfiles([]),
    });
  }

  private applyProfiles(items: AiProfileChoice[]): void {
    this.profiles.set(items);
    const ids = items.map((item) => item.id);
    const next = pickAiProfileId(readSavedAiProfile(), this.profileId(), ids);
    if (next !== this.profileId()) this.profileId.set(next);
    this.profilesLoaded.set(true);
  }

  private post(body: { human_id: string; uuid?: string }): void {
    const profile = this.profileId();
    if (!profile) {
      this.launchError.set('Нет доступной модели');
      return;
    }
    this.launching.set(true);
    this.api.startCheck({ ...body, ai_profile: profile }).subscribe({
      next: (response) => {
        this.launching.set(false);
        this.session.rememberCheck(response.check_id);
        void this.router.navigate(['/checks', response.check_id]);
      },
      error: (error: unknown) => {
        this.launching.set(false);
        if (!(error instanceof HttpErrorResponse)) {
          this.launchError.set(errorText(error, 'Не удалось запустить проверку.'));
          return;
        }
        const code = errorCode(error);
        if (code === 'collision') {
          this.blockedHumanId.set(body.human_id);
          this.notice.set('collision');
          return;
        }
        if (code === 'not_found') {
          this.notice.set('missing');
          return;
        }
        if (code === 'pair_not_found') {
          this.pairText.set(errorText(error, 'Пара human_id и uuid не найдена в кэше. Скачивание не начато.'));
          this.notice.set('pair');
          return;
        }
        this.launchError.set(errorText(error, 'Не удалось запустить проверку.'));
      },
    });
  }
}
