import { isExactNpmVersion } from '../source/validation';

export type ImmutableArtifactLocator =
  | { kind: 'npm'; package: string; version: string; integrity: string; registry?: string }
  | { kind: 'git'; repository: string; commit: string; subdir?: string }
  | { kind: 'artifact'; uri: string; digest: string };

export function normalizeImmutableArtifactLocator(locator: ImmutableArtifactLocator): ImmutableArtifactLocator {
  if (locator.kind === 'npm') {
    if (!locator.package.trim() || !isExactNpmVersion(locator.version) || !locator.integrity.trim()) {
      throw new Error('Portable npm locators require an exact version and integrity');
    }
    return {
      kind: 'npm',
      package: locator.package.trim(),
      version: locator.version,
      integrity: locator.integrity,
      ...(locator.registry ? { registry: normalizeRegistry(locator.registry) } : {}),
    };
  }
  if (locator.kind === 'git') {
    if (!locator.repository.trim() || !/^[a-f0-9]{40}$/i.test(locator.commit)) {
      throw new Error('Portable Git locators require an exact commit');
    }
    return {
      kind: 'git',
      repository: locator.repository.trim(),
      commit: locator.commit.toLowerCase(),
      ...(locator.subdir ? { subdir: locator.subdir } : {}),
    };
  }
  if (!locator.uri.trim() || !/^[a-z0-9]+:[^\s]+$/i.test(locator.uri) || !locator.digest.trim()) {
    throw new Error('Portable artifact locators require a retrievable URI and content digest');
  }
  if (locator.uri.startsWith('file:')) throw new Error('Machine-local artifact locators are not portable');
  return { kind: 'artifact', uri: locator.uri, digest: locator.digest };
}

function normalizeRegistry(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Portable npm registry must be an absolute HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Portable npm registry must use HTTP(S)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Portable npm registry must not contain credentials, query parameters, or fragments');
  }
  return url.toString().replace(/\/$/, '');
}
