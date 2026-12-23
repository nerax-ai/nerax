import type { PluginManifest, PluginPermissionsManifest } from './types';

export interface PluginPermissionRequest {
  name: string;
  reason?: string;
  optional?: boolean;
  details?: unknown;
}

export interface PluginPermissionDecision {
  allowed: boolean;
  denied?: PluginPermissionRequest[];
  reason?: string;
}

export type PluginPermissionPolicy = (
  request: PluginPermissionRequest,
  manifest: PluginManifest,
) => boolean | PluginPermissionDecision | Promise<boolean | PluginPermissionDecision>;

export function normalizePermissions(permissions: PluginPermissionsManifest | undefined): PluginPermissionRequest[] {
  if (!permissions) return [];
  if (Array.isArray(permissions)) {
    return permissions.map((entry) =>
      typeof entry === 'string'
        ? { name: entry }
        : { name: entry.name, reason: entry.reason, optional: entry.optional, details: entry },
    );
  }

  return Object.entries(permissions).map(([name, details]) =>
    details && typeof details === 'object'
      ? {
          name,
          reason: typeof (details as Record<string, unknown>).reason === 'string' ? (details as Record<string, unknown>).reason as string : undefined,
          optional: (details as Record<string, unknown>).optional === true,
          details,
        }
      : { name, details },
  );
}

export async function evaluatePermissions(
  manifest: PluginManifest,
  policy?: PluginPermissionPolicy,
): Promise<PluginPermissionDecision> {
  const requests = normalizePermissions(manifest.permissions);
  if (!policy || requests.length === 0) return { allowed: true };

  const denied: PluginPermissionRequest[] = [];
  const deniedReasons: string[] = [];
  for (const request of requests) {
    const decision = await policy(request, manifest);
    const allowed = typeof decision === 'boolean' ? decision : decision.allowed;
    if (!allowed && !request.optional) {
      denied.push(request);
      if (typeof decision !== 'boolean' && decision.reason) deniedReasons.push(decision.reason);
    }
  }

  return denied.length === 0
    ? { allowed: true }
    : {
        allowed: false,
        denied,
        reason: deniedReasons.length > 0
          ? deniedReasons.join('; ')
          : `Denied plugin permissions: ${denied.map((entry) => entry.name).join(', ')}`,
      };
}
