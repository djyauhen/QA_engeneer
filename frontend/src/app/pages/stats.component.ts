import { Component, computed, inject, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { formatTimestamp } from '../core/format';
import { errorText } from '../core/http-error';
import {
  CheckStatsReport,
  EMPTY_STATS,
  STATS_PERIOD_LABELS,
  STATS_PERIODS,
  StatsPeriod,
} from '../core/models';

@Component({
  selector: 'app-stats',
  template: `
    <h1>Статистика</h1>
    @if (loading()) {
      <p>Загрузка…</p>
    } @else if (error()) {
      <p class="alert error" role="alert">{{ error() }}</p>
    } @else if (empty()) {
      <p class="empty">{{ emptyStats }}</p>
    } @else if (report(); as data) {
      @if (data.journal_since) {
        <p class="stats-since">Всё время считается с {{ formatTimestamp(data.journal_since) }}.</p>
      }
      <div class="stats-periods" role="tablist" aria-label="Период">
        @for (period of periods; track period) {
          <button
            type="button"
            role="tab"
            class="secondary"
            [class.stats-period-active]="selected() === period"
            [attr.aria-selected]="selected() === period"
            (click)="selected.set(period)"
          >
            {{ labels[period] }}
          </button>
        }
      </div>
      @if (slice(); as current) {
        <div class="metric-grid">
          <div class="metric-cell">
            <span class="metric-label">Проверки</span>
            <span class="metric-value">{{ current.checks }}</span>
          </div>
        </div>
        @if (current.models.length === 0) {
          <p class="empty">В этом периоде проверок нет.</p>
        } @else {
          <div class="table-scroll">
            <table class="data stats-models" aria-label="Модели">
              <thead>
                <tr>
                  <th>Модель</th>
                  <th class="col-checks">Проверки</th>
                </tr>
              </thead>
              <tbody>
                @for (model of current.models; track model.id + model.label) {
                  <tr>
                    <td>{{ model.label }}</td>
                    <td class="col-checks">{{ model.checks }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      }
    }
  `,
})
export class StatsComponent {
  private readonly api = inject(ApiService);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly report = signal<CheckStatsReport | null>(null);
  readonly selected = signal<StatsPeriod>('month');
  readonly periods = STATS_PERIODS;
  readonly labels = STATS_PERIOD_LABELS;
  readonly emptyStats = EMPTY_STATS;
  readonly formatTimestamp = formatTimestamp;
  readonly empty = computed(() => {
    const data = this.report();
    return !!data && data.journal_since == null && data.periods.all.checks === 0;
  });
  readonly slice = computed(() => this.report()?.periods[this.selected()] ?? null);

  constructor() {
    this.api.checkStats().subscribe({
      next: (response) => {
        this.loading.set(false);
        this.report.set(response);
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.report.set(null);
        this.error.set(errorText(error, 'Не удалось загрузить статистику.'));
      },
    });
  }
}
