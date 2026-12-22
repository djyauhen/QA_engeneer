import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { pickAiProfileId, readSavedAiProfile, writeSavedAiProfile } from '../core/ai-profile';
import { ApiService } from '../core/api.service';
import { errorText } from '../core/http-error';
import { formatTimestamp, inputValue } from '../core/format';
import { AiProfileChoice, KeitaroCatalogItem } from '../core/models';

@Component({
  selector: 'app-keitaro-launch',
  template: `
    <h1>Запуск Кейтаро</h1>
    <p class="meta">Лендинги и офферы трекера. Проверяется страница, которую отдаёт Кейтаро.</p>
    @if (refreshedAt()) {
      <p class="meta">Обновлено {{ formatTimestamp(refreshedAt()) }}</p>
    }
    <div class="toolbar">
      <div class="field field-search">
        <label for="kt-search">Поиск</label>
        <input id="kt-search" [value]="query()" (input)="query.set(inputValue($event))" />
      </div>
      <button type="button" class="secondary" (click)="refresh()" [disabled]="refreshing()" [attr.aria-busy]="refreshing()">
        Обновить
      </button>
      <div class="spacer"></div>
      <div class="field field-model">
        <label for="kt-ai-profile">Модель</label>
        <select id="kt-ai-profile" [value]="profileId()" [disabled]="profiles().length === 0" (change)="onProfile($event)">
          @for (item of profiles(); track item.id) {
            <option [value]="item.id">{{ item.label }}</option>
          }
        </select>
      </div>
    </div>
    @if (refreshError()) {
      <p class="alert error" role="alert">{{ refreshError() }}</p>
    }
    @if (launchError()) {
      <p class="alert error" role="alert">{{ launchError() }}</p>
    }
    @if (loading()) {
      <p>Загрузка…</p>
    } @else if (loaded() && items().length === 0) {
      <p class="empty">В каталоге Кейтаро нет записей.</p>
    } @else if (loaded() && filtered().length === 0) {
      <p class="empty">Ничего не найдено.</p>
    } @else if (loaded()) {
      <div class="table-scroll">
        <table class="data catalog" aria-label="Каталог Кейтаро">
          <thead>
            <tr>
              <th class="id">id</th>
              <th>Тип</th>
              <th class="name">Название</th>
              <th class="created">Создано</th>
            </tr>
          </thead>
          <tbody>
            @for (row of filtered(); track row.human_id; let index = $index) {
              <tr
                class="clickable"
                [id]="'kt-row-' + row.human_id"
                tabindex="0"
                (click)="launchRow(row)"
                (keydown)="onRowKey($event, row, index)"
              >
                <td class="mono id">{{ row.id }}</td>
                <td>{{ kindLabel(row.kind) }}</td>
                <td class="name">{{ row.name }}</td>
                <td class="created">{{ formatTimestamp(row.created_at) }}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    }
  `,
})
export class KeitaroLaunchComponent {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  readonly query = signal('');
  readonly items = signal<KeitaroCatalogItem[]>([]);
  readonly refreshedAt = signal<string | null>(null);
  readonly profiles = signal<AiProfileChoice[]>([]);
  readonly profileId = signal('');
  readonly loading = signal(true);
  readonly loaded = signal(false);
  readonly refreshing = signal(false);
  readonly refreshError = signal('');
  readonly launchError = signal('');
  readonly launching = signal(false);
  readonly inputValue = inputValue;
  readonly formatTimestamp = formatTimestamp;

  readonly filtered = computed(() => {
    const query = this.query().trim().toLowerCase();
    const items = this.items();
    if (!query) return items;
    return items.filter(
      (row) =>
        String(row.id).includes(query) ||
        row.name.toLowerCase().includes(query) ||
        this.kindLabel(row.kind).toLowerCase().includes(query),
    );
  });

  constructor() {
    this.load();
    this.api.aiProfiles().subscribe({
      next: (response) => {
        const profiles = response.profiles ?? [];
        this.profiles.set(profiles);
        const next = pickAiProfileId(readSavedAiProfile(), this.profileId(), profiles.map((item) => item.id));
        if (next) this.profileId.set(next);
      },
      error: () => this.profiles.set([]),
    });
  }

  kindLabel(kind: KeitaroCatalogItem['kind']): string {
    return kind === 'landing' ? 'Лендинг' : 'Оффер';
  }

  load(): void {
    this.loading.set(true);
    this.api.keitaroCatalog().subscribe({
      next: (response) => {
        this.items.set(response.items ?? []);
        this.refreshedAt.set(response.refreshed_at ?? null);
        this.loaded.set(true);
        this.loading.set(false);
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.refreshError.set(errorText(error, 'Не удалось загрузить каталог Кейтаро.'));
      },
    });
  }

  refresh(): void {
    this.refreshing.set(true);
    this.refreshError.set('');
    this.api.refreshKeitaroCatalog().subscribe({
      next: (response) => {
        this.items.set(response.items ?? []);
        this.refreshedAt.set(response.refreshed_at ?? null);
        this.loaded.set(true);
        this.refreshing.set(false);
      },
      error: (error: unknown) => {
        this.refreshing.set(false);
        this.refreshError.set(errorText(error, 'Не удалось обновить каталог Кейтаро'));
      },
    });
  }

  onProfile(event: Event): void {
    const value = inputValue(event);
    if (!this.profiles().some((item) => item.id === value)) return;
    this.profileId.set(value);
    writeSavedAiProfile(value);
  }

  launchRow(row: KeitaroCatalogItem): void {
    if (this.launching()) return;
    const profile = this.profileId();
    if (!profile) {
      this.launchError.set('Нет доступной модели');
      return;
    }
    this.launching.set(true);
    this.launchError.set('');
    this.api
      .startKeitaroCheck({ source: 'keitaro', kind: row.kind, id: row.id, ai_profile: profile })
      .subscribe({
        next: (response) => {
          this.launching.set(false);
          void this.router.navigate(['/checks', response.check_id]);
        },
        error: (error: unknown) => {
          this.launching.set(false);
          this.launchError.set(errorText(error, 'Не удалось запустить проверку.'));
        },
      });
  }

  onRowKey(event: KeyboardEvent, row: KeitaroCatalogItem, index: number): void {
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
    queueMicrotask(() => document.getElementById(`kt-row-${next.human_id}`)?.focus());
  }
}
