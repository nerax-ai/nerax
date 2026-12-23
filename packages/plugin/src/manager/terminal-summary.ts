import type { DesiredPluginState, SupplyStateStore, SupplyTerminalSummary } from '../supply/state-store';
import type { ManagerDiagnostic } from './diagnostic';

export async function persistManagerDiagnostic(
  store: SupplyStateStore,
  desired: DesiredPluginState,
  diagnostic: ManagerDiagnostic,
  assertOwned: () => void,
): Promise<void> {
  const status: SupplyTerminalSummary['status'] =
    diagnostic.code === 'cleanup_degraded'
      ? 'succeeded'
      : diagnostic.code === 'dependency_missing' || diagnostic.code === 'cancelled'
        ? 'pending'
        : 'failed';
  await persistTerminalSummary(
    store,
    desired,
    {
      status,
      code: diagnostic.code,
      message: diagnostic.message,
      retryable: diagnostic.retryable,
      at: new Date().toISOString(),
    },
    assertOwned,
  );
}

export async function persistTerminalSummary(
  store: SupplyStateStore,
  desired: DesiredPluginState,
  summary: SupplyTerminalSummary,
  assertOwned: () => void,
): Promise<void> {
  assertOwned();
  await store.updateTerminalSummary({
    pluginId: desired.id,
    expectedUpdatedAt: desired.updatedAt,
    summary,
  });
}
