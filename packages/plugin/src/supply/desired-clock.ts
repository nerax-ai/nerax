import type { SupplyStateSnapshot } from './state-store';

export function nextDesiredTimestamp(current: SupplyStateSnapshot): string {
  // updatedAt is also the persisted CAS token used by terminal summaries.
  // Advance the snapshot clock even on removal to avoid ABA after reinstall.
  let clock = Math.max(Date.now(), (Date.parse(current.updatedAt) || 0) + 1);
  for (const record of Object.values(current.plugins)) clock = Math.max(clock, (Date.parse(record.updatedAt) || 0) + 1);
  return new Date(clock).toISOString();
}
