declare const serviceTokenType: unique symbol;

export interface ServiceToken<T> {
  readonly id: string;
  readonly [serviceTokenType]?: (value: T) => T;
}

export interface ServiceDeclarations {
  required?: string[];
  optional?: string[];
  provided?: string[];
}

export type ServiceDeclarationIssueCode = 'invalid_services' | 'invalid_service_id' | 'duplicate_service';

export interface ServiceDeclarationIssue {
  code: ServiceDeclarationIssueCode;
  field: string;
  message: string;
}

export interface ServiceDeclarationValidationResult {
  ok: boolean;
  services?: ServiceDeclarations;
  issues: ServiceDeclarationIssue[];
}

const serviceIdPattern = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/;

export function normalizeServiceId(value: string): string {
  const normalized = value.trim();
  if (!serviceIdPattern.test(normalized) || normalized.includes('..')) {
    throw new Error(`Invalid service id: ${value}`);
  }
  return normalized;
}

export function createServiceToken<T>(id: string): ServiceToken<T> {
  return Object.freeze({ id: normalizeServiceId(id) }) as ServiceToken<T>;
}

export function normalizeServiceDeclarations(raw: unknown): ServiceDeclarationValidationResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ code: 'invalid_services', field: 'services', message: 'services must be an object' }],
    };
  }
  const issues: ServiceDeclarationIssue[] = [];
  const services: ServiceDeclarations = {};
  const seen = new Map<string, string>();
  for (const category of ['required', 'optional', 'provided'] as const) {
    const declared = raw[category];
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) {
      issues.push({ code: 'invalid_services', field: `services.${category}`, message: `${category} services must be an array` });
      continue;
    }
    const normalized: string[] = [];
    for (const [index, value] of declared.entries()) {
      const field = `services.${category}[${index}]`;
      if (typeof value !== 'string') {
        issues.push({ code: 'invalid_service_id', field, message: 'Service id must be a string' });
        continue;
      }
      let id: string;
      try {
        id = normalizeServiceId(value);
      } catch {
        issues.push({ code: 'invalid_service_id', field, message: `Invalid service id: ${value}` });
        continue;
      }
      const previous = seen.get(id);
      if (previous) {
        issues.push({ code: 'duplicate_service', field, message: `Duplicate service id ${id}; first declared at ${previous}` });
        continue;
      }
      seen.set(id, field);
      normalized.push(id);
    }
    services[category] = normalized.sort((left, right) => left.localeCompare(right));
  }
  return issues.length === 0 ? { ok: true, services, issues } : { ok: false, issues };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
