import type { TurnCotEntry } from './protocol/types.js';

export type CoordinatorDisplayEntry = Extract<TurnCotEntry, { kind: 'thinking' }>;
export const COORDINATOR_DISPLAY_LIMIT = 32;
// Match the stable host's public-summary safety backstop, not private CoT extraction.
const CREDENTIAL = /\bbearer\s+\S|\b(?:authorization|cookie|password|passwd|api[_-]?key|(?:access[_-]?)?token|secret)\b["']?\s*[:=]\s*\S|--(?:password|token|api-key)\s+\S|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

export function publicCoordinatorSummary(text: string): string | undefined {
  const clean = text.trim();
  if (!clean || clean.length > 1000 || CREDENTIAL.test(clean)
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|<\/?[a-z][^>]*>|!\[/i.test(clean)) return;
  return clean;
}

export function validCoordinatorDisplay(value: unknown): value is CoordinatorDisplayEntry[] {
  return Array.isArray(value) && value.length <= COORDINATOR_DISPLAY_LIMIT
    && new Set(value.map((entry) => entry?.id)).size === value.length
    && value.every((entry) => entry && entry.kind === 'thinking' && typeof entry.id === 'string'
      && Object.keys(entry).every((key) => ['kind', 'id', 'text'].includes(key))
      && /^item-[a-f0-9]{32}$/.test(entry.id) && typeof entry.text === 'string'
      && publicCoordinatorSummary(entry.text) === entry.text);
}
