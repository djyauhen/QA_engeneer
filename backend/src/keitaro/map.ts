export type KeitaroKind = 'landing' | 'offer';

export interface KeitaroCard {
  kind: KeitaroKind;
  id: number;
  human_id: string;
  name: string;
  created_at: string;
  state: string;
  entity_type: string;
  action_type: string;
  action_payload: string;
  countries: string[];
  affiliate_network: string;
}

export interface KeitaroScreenItem {
  kind: KeitaroKind;
  id: number;
  human_id: string;
  name: string;
  created_at: string;
  state: string;
  entity_type: string;
}

export function keitaroHumanId(kind: KeitaroKind, id: number): string {
  return kind === 'landing' ? `kt-l-${id}` : `kt-o-${id}`;
}

export function keitaroUuid(kind: KeitaroKind, id: number): string {
  return `kt:${kind}:${id}`;
}

export function mapLanding(row: unknown): KeitaroCard | null {
  return mapEntity(row, 'landing', 'landing_type');
}

export function mapOffer(row: unknown): KeitaroCard | null {
  return mapEntity(row, 'offer', 'offer_type');
}

export function toKeitaroScreenItem(card: KeitaroCard): KeitaroScreenItem {
  return {
    kind: card.kind,
    id: card.id,
    human_id: card.human_id,
    name: card.name,
    created_at: card.created_at,
    state: card.state,
    entity_type: card.entity_type,
  };
}

export function sortKeitaroByIdDesc(cards: KeitaroCard[]): KeitaroCard[] {
  return cards
    .map((card, index) => ({ card, index }))
    .sort((a, b) => b.card.id - a.card.id || a.index - b.index)
    .map((item) => item.card);
}

function mapEntity(row: unknown, kind: KeitaroKind, typeKey: string): KeitaroCard | null {
  if (!row || typeof row !== 'object') return null;
  const record = row as Record<string, unknown>;
  const id = typeof record.id === 'number' && Number.isInteger(record.id) ? record.id : Number.NaN;
  if (!Number.isInteger(id) || id <= 0) return null;
  return {
    kind,
    id,
    human_id: keitaroHumanId(kind, id),
    name: typeof record.name === 'string' ? record.name : '',
    created_at: createdAt(record.created_at),
    state: typeof record.state === 'string' ? record.state : '',
    entity_type: typeof record[typeKey] === 'string' ? record[typeKey] : '',
    action_type: typeof record.action_type === 'string' ? record.action_type : '',
    action_payload: payloadText(record.action_payload),
    countries: kind === 'offer' ? stringList(record.country) : [],
    affiliate_network: typeof record.affiliate_network === 'string' ? record.affiliate_network : '',
  };
}

function createdAt(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { date?: unknown }).date === 'string') {
    return (value as { date: string }).date;
  }
  return '';
}

function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return '';
  return '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}
