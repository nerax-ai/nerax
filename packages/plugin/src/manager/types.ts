import type { ServiceAccessPolicy } from '../runtime/service-graph';
import type { EventAccessPolicy } from '../runtime/event-composer';
import type { SupplyStateStore } from '../supply/state-store';
import type { CandidateAuthorizationPolicy, CandidateSource } from './candidate';
import type { ManagerDesiredMutation } from './desired-state';
import type { ManagerDiagnostic, ManagerSanitizer } from './diagnostic';
import type { ManagerOperationHandle } from './operation';
import type { ManagerActualState, ManagerSnapshot, ObservationProjection } from './snapshot';
import type { WriterLeaseOptions } from './writer-lease';

export type ObservationAction =
  | 'snapshot'
  | 'subscribe'
  | 'resolve'
  | 'query'
  | 'wait'
  | 'catalog'
  | 'inspect'
  | 'version'
  | 'lock';

export interface ObservationRequest {
  action: ObservationAction;
  context?: unknown;
  pluginId?: string;
  operationId?: string;
  affectedPluginIds?: readonly string[];
}

export type ObservationDecision = boolean | ObservationProjection;
export type ObservationPolicy = (request: ObservationRequest) => ObservationDecision | Promise<ObservationDecision>;

export type MutationPolicy = (request: {
  action: 'mutate' | 'cancel';
  context?: unknown;
  mutation?: ManagerDesiredMutation;
  operationId?: string;
  affectedPluginIds?: readonly string[];
}) => boolean | Promise<boolean>;

export interface ManagerEvent {
  kind: 'state' | 'diagnostic' | 'operation' | 'reconcile';
  desiredRevision: number;
  managerEpoch: string;
  affectedPluginIds: string[];
  pluginId?: string;
  operationId?: string;
  generation?: number;
  state?: ManagerActualState;
  outcome?: string;
  diagnostic?: ManagerDiagnostic;
}

export type ManagerEventDraft = Omit<ManagerEvent, 'managerEpoch' | 'affectedPluginIds'> & {
  affectedPluginIds?: string[];
};

export type ManagerMutationResult =
  | {
      accepted: true;
      desiredRevision: number;
      targetGenerations: Record<string, number>;
      operation: ManagerOperationHandle;
    }
  | {
      accepted: false;
      reason: 'revision_conflict';
      currentRevision: number;
      snapshot: ManagerSnapshot;
    };

export interface PluginManagerOptions {
  runtimeDomainId: string;
  store: SupplyStateStore;
  leaseRoot: string;
  candidateSource: CandidateSource;
  readOnly?: boolean;
  reconcileIntervalMs?: number;
  operationTimeoutMs?: number;
  cleanupGraceMs?: number;
  eventCapacity?: number;
  subscriberCapacity?: number;
  operationCapacity?: number;
  writerLeaseOptions?: WriterLeaseOptions;
  policyRevision?: string | number | (() => string | number);
  authorizeMutation?: MutationPolicy;
  authorizeCandidate?: CandidateAuthorizationPolicy;
  authorizeService?: ServiceAccessPolicy;
  authorizeEvent?: EventAccessPolicy;
  authorizeObservation?: ObservationPolicy;
  sanitize?: ManagerSanitizer;
}

export class ManagerAuthorizationError extends Error {
  /** Stable across independently installed copies of the host and contracts. */
  readonly code = 'manager_authorization_denied';
  constructor(readonly action: string) {
    super(`Manager authorization denied: ${action}`);
    this.name = 'ManagerAuthorizationError';
  }
}
