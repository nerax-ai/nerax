const sensitiveSourceParams = new Set([
  'access_token',
  'apikey',
  'api_key',
  'authorization',
  'auth',
  'client_secret',
  'deploy_key',
  'key',
  'password',
  'private_key',
  'private_token',
  'secret',
  'token',
]);

type QueryScrubMode = 'sensitive' | 'all';

function normalizedSourceParamName(value: string): string {
  try {
    return decodeURIComponent(value).toLowerCase();
  } catch (error) {
    void error;
    return value.toLowerCase();
  }
}

export function isSensitiveSourceParam(value: string): boolean {
  const normalized = normalizedSourceParamName(value);
  if (sensitiveSourceParams.has(normalized)) return true;
  if (/(?:^|[_.-])(token|secret|password)$/.test(normalized)) return true;
  if (/(?:^|[_.-])(api|auth|access|deploy|private)[_.-]?key$/.test(normalized)) return true;
  return /(token|secret|password)$/.test(normalized);
}

function scrubUrlUserInfo(text: string): string {
  return text.replace(/([a-z][a-z\d+.-]*:\/\/)([^/?#\s@]+)@/gi, '$1[redacted]@');
}

function scrubQueryParams(text: string, mode: QueryScrubMode): string {
  return text.replace(
    /([?&])([^=&#]+)(?:=([^&#]*))?/g,
    (match, prefix: string, key: string, rawValue: string | undefined) => {
      if (mode === 'all') return rawValue === undefined ? `${prefix}${key}` : `${prefix}${key}=[redacted]`;
      return rawValue !== undefined && isSensitiveSourceParam(key) ? `${prefix}${key}=[redacted]` : match;
    },
  );
}

function scrubUrlForLog(value: string, mode: QueryScrubMode): string {
  try {
    const url = new URL(value);
    if (url.username) url.username = 'redacted';
    if (url.password) url.password = 'redacted';
    for (const key of [...url.searchParams.keys()]) {
      if (mode === 'all' || isSensitiveSourceParam(key)) url.searchParams.set(key, '[redacted]');
    }
    return scrubQueryParams(scrubUrlUserInfo(url.toString()), mode).replace(/%5Bredacted%5D/gi, '[redacted]');
  } catch (error) {
    void error;
    return scrubQueryParams(scrubUrlUserInfo(value), mode);
  }
}

export function scrubSourceForLog(value: string): string {
  return scrubUrlForLog(value, 'sensitive');
}

export function scrubUnsafeSourceForLog(value: string): string {
  return scrubUrlForLog(value, 'all');
}

export function stripSensitiveQueryParams(value: string): string {
  const queryIdx = value.indexOf('?');
  if (queryIdx === -1) return value;

  const hashIdx = value.indexOf('#', queryIdx);
  const before = value.slice(0, queryIdx);
  const query = value.slice(queryIdx + 1, hashIdx === -1 ? undefined : hashIdx);
  const suffix = hashIdx === -1 ? '' : value.slice(hashIdx);
  const kept = query.split('&').filter((part) => {
    const key = part.split('=', 1)[0] ?? '';
    return !isSensitiveSourceParam(key);
  });
  return kept.length === 0 ? `${before}${suffix}` : `${before}?${kept.join('&')}${suffix}`;
}

export function stripSourceCredentials(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (isSensitiveSourceParam(key)) url.searchParams.delete(key);
    }
    return stripSensitiveQueryParams(url.toString())
      .replace(/\/$/, '')
      .replace(/\.git$/, '');
  } catch (error) {
    void error;
    return stripSensitiveQueryParams(value.replace(/([a-z][a-z\d+.-]*:\/\/)([^/?#\s@]+)@/gi, '$1')).replace(
      /\.git$/,
      '',
    );
  }
}

export function hasUrlCredentialsOrQuery(value: string): boolean {
  if (value.includes('?')) return true;
  try {
    const url = new URL(value);
    return url.username.length > 0 || url.password.length > 0 || url.search.length > 0;
  } catch (error) {
    void error;
    return /[a-z][a-z\d+.-]*:\/\/[^/?#\s@]+@/i.test(value);
  }
}
