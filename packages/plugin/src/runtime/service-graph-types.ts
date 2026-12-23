import type { ServiceToken } from '../contract/service-token';

export interface RuntimeOwner {
  pluginId: string;
  generation: number;
}

export type ServiceAccessAction = 'provide' | 'consume' | 'shadow';

export interface ServiceAccessRequest {
  action: ServiceAccessAction;
  tokenId: string;
  scope: ServiceScopeContext;
  requester: RuntimeOwner;
  provider?: RuntimeOwner;
}

export type ServiceAccessPolicy = (request: ServiceAccessRequest) => boolean;

export interface ServiceGraphOptions {
  authorize?: ServiceAccessPolicy;
}

export interface ServiceScopeContext {
  readonly id: string;
  readonly kind: string;
  readonly owner: RuntimeOwner;
  readonly parent?: ServiceScopeContext;
}

export interface CreateServiceScopeOptions {
  id: string;
  kind: string;
  owner: RuntimeOwner;
  parent?: ServiceScopeContext;
  signal?: AbortSignal;
}

export interface ServiceBinding<T = unknown> {
  readonly tokenId: string;
  readonly value: T;
  readonly owner: RuntimeOwner;
  readonly scope: ServiceScopeContext;
}

export interface ServiceTopologyChange {
  readonly tokenId: string;
  readonly previous?: ServiceBinding;
  readonly current?: ServiceBinding;
}

/** A committed batch within one exact scope; consumers must filter scopes they own. */
export interface ServiceTopologyEvent {
  readonly scope: ServiceScopeContext;
  readonly changes: readonly ServiceTopologyChange[];
}

export interface StagedService<T = unknown> {
  token: ServiceToken<T> | { readonly id: string } | string;
  value: T;
}

export interface ReplacementService<T = unknown> extends StagedService<T> {
  owner: RuntimeOwner;
}

export interface ServiceGateDenial {
  tokenId: string;
  required: boolean;
  error: ServiceGraphError;
}

export interface ServiceGateResult {
  ready: boolean;
  required: Map<string, ServiceBinding>;
  optional: Map<string, ServiceBinding | undefined>;
  missingRequired: string[];
  denied: ServiceGateDenial[];
}

export type ServiceRevocationReason =
  | 'token-withdrawn'
  | 'provider-terminated'
  | 'scope-aborted'
  | 'scope-closed'
  | 'generation-revoked';

export interface ServiceRevocationEvent {
  tokenId: string;
  provider: RuntimeOwner;
  consumer: RuntimeOwner;
  reason: ServiceRevocationReason;
}

export interface ServiceDependencyObservation {
  gate: ServiceGateResult;
  dispose(): void;
}

export type ServiceGraphErrorCode =
  | 'unknown_scope'
  | 'scope_closed'
  | 'service_missing'
  | 'provide_denied'
  | 'cross_plugin_denied'
  | 'parent_shadow_denied'
  | 'provider_conflict'
  | 'duplicate_staged_provider';

export class ServiceGraphError extends Error {
  readonly code: ServiceGraphErrorCode;
  readonly tokenId?: string;
  readonly scopeId?: string;

  constructor(code: ServiceGraphErrorCode, message: string, details: { tokenId?: string; scopeId?: string } = {}) {
    super(message);
    this.name = 'ServiceGraphError';
    this.code = code;
    if (details.tokenId !== undefined) this.tokenId = details.tokenId;
    if (details.scopeId !== undefined) this.scopeId = details.scopeId;
  }
}
