import { callApi } from './api';
import { standardTerm } from './terms';

export interface SearchLabelEntry {
  key: string;
  label: string;
}

/** The film order states, in the API's order, worded by the standard terms first (as every list does). */
export async function loadLabelEntries(): Promise<SearchLabelEntry[]> {
  const result = await callApi<{ filmSupplyOrderStates?: Array<{ key?: unknown; label?: unknown }> }>('/api/status-labels');
  const entries = result.ok && Array.isArray(result.data?.filmSupplyOrderStates) ? result.data.filmSupplyOrderStates : [];
  return entries
    .filter((entry): entry is { key: string; label: string } => typeof entry?.key === 'string' && typeof entry?.label === 'string')
    .map((entry) => ({ key: entry.key, label: standardTerm('filmSupplyOrderStates', entry.key)?.ja ?? entry.label }));
}
