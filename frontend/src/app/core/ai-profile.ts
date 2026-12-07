/** UI preference for the launch-page model select. Not a session secret. */
export const AI_PROFILE_STORAGE_KEY = 'qa.ai-profile';

/**
 * Pick the select value from the in-memory choice, then the saved id, then deepseek, then the first id.
 * Callers persist only an explicit user choice. A fallback must not be written back.
 */
export function pickAiProfileId(saved: string, current: string, available: readonly string[]): string {
  if (current.length > 0 && available.includes(current)) return current;
  if (saved.length > 0 && available.includes(saved)) return saved;
  if (available.includes('deepseek')) return 'deepseek';
  return available[0] ?? '';
}

export function readSavedAiProfile(): string {
  try {
    return localStorage.getItem(AI_PROFILE_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function writeSavedAiProfile(id: string): void {
  try {
    localStorage.setItem(AI_PROFILE_STORAGE_KEY, id);
  } catch {
    /* Preference stays in memory for this visit. */
  }
}
