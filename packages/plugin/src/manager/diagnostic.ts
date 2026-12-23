import { scrubSourceForLog } from '../source/redaction';

export type ManagerDiagnosticCode =
  | 'reconcile_failed'
  | 'authorization_denied'
  | 'dependency_cycle'
  | 'dependency_missing'
  | 'setup_failed'
  | 'cleanup_degraded'
  | 'operation_stuck'
  | 'cancelled';

export interface ManagerDiagnostic {
  code: ManagerDiagnosticCode;
  message: string;
  retryable: boolean;
  degraded?: boolean;
  details?: unknown;
}

export type ManagerSanitizer = (value: unknown) => unknown;

export function sanitizeManagerValue<T>(value: T, hostSanitizer?: ManagerSanitizer): T {
  const hostValue = hostSanitizer ? hostSanitizer(value) : value;
  return sanitize(hostValue, new WeakSet()) as T;
}

export function diagnosticFromError(
  code: ManagerDiagnosticCode,
  error: unknown,
  options: { retryable?: boolean; degraded?: boolean; sanitizer?: ManagerSanitizer } = {},
): ManagerDiagnostic {
  const summary = errorSummary(error);
  return sanitizeManagerValue(
    {
      code,
      message: summary.message,
      retryable: options.retryable ?? false,
      ...(options.degraded === undefined ? {} : { degraded: options.degraded }),
      details: summary,
    },
    options.sanitizer,
  );
}

function sanitize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return scrubSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (value instanceof Error) return sanitize(errorSummary(value), seen);
  if (typeof value !== 'object') return scrubSensitiveText(String(value));
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => sanitize(entry, seen));
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = isSecretKey(key) ? '[redacted]' : sanitize(entry, seen);
  }
  return output;
}

function errorSummary(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: 'Error', message: String(error) };
}

function isSecretKey(key: string): boolean {
  return /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/i.test(key);
}

function scrubSensitiveText(value: string): string {
  return scrubSourceForLog(value)
    .replace(
      /((?:api[_-]?key|token|secret|password|credential|authorization|cookie)\s*[=:]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    )
    .slice(0, 4_000);
}
