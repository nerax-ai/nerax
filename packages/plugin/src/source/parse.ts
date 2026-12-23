import { StorageError } from '@nerax-ai/storage';
import { scrubUnsafeSourceForLog } from './redaction';
import type { PluginSourceDescriptor } from './types';
import { isExactNpmVersion } from './validation';

export function stripFileSourceDecorators(value: string): string {
  const queryIdx = value.indexOf('?');
  const hashIdx = value.indexOf('#');
  const cutIdx = queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx);
  return cutIdx === -1 ? value : value.slice(0, cutIdx);
}

function splitAtBranchAndSubdir(raw: string): { base: string; branch?: string; subdir?: string } {
  const hashIdx = raw.indexOf('#');
  const beforeSubdir = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const scheme = beforeSubdir.match(/^[a-z][a-z\d+.-]*:\/\//i);
  const pathStart = scheme ? beforeSubdir.indexOf('/', scheme[0].length) : 0;
  const branchSearchStart = pathStart === -1 ? beforeSubdir.length : Math.max(0, pathStart);
  const queryIdx = beforeSubdir.indexOf('?');
  const branchSearchEnd = queryIdx === -1 ? beforeSubdir.length : queryIdx;
  const atIdx = beforeSubdir.lastIndexOf('@', branchSearchEnd);
  const branchIdx = atIdx >= branchSearchStart ? atIdx : -1;
  const base = branchIdx !== -1 ? raw.slice(0, branchIdx) : beforeSubdir;
  const branch = branchIdx !== -1 ? raw.slice(branchIdx + 1, hashIdx === -1 ? undefined : hashIdx) : undefined;
  const subdir = hashIdx !== -1 ? raw.slice(hashIdx + 1) : undefined;
  return { base, branch, subdir };
}

export function remoteInstallArg(prefix: string, base: string, branch?: string, subdir?: string): string {
  return `${prefix}${base}${branch ? `@${branch}` : ''}${subdir ? `#${subdir}` : ''}`;
}

function fileSourceDescriptor(ref: string): PluginSourceDescriptor {
  return { type: 'file', ref, installArg: ref };
}

function githubSourceDescriptor(ref: string): PluginSourceDescriptor {
  const { base, branch, subdir } = splitAtBranchAndSubdir(ref);
  return { type: 'github', ref: base, installArg: remoteInstallArg('github:', base, branch, subdir), branch, subdir };
}

function npmSourceDescriptor(spec: string): PluginSourceDescriptor {
  const parsed = splitExactNpmVersion(spec);
  return {
    type: 'npm',
    ref: parsed.ref,
    installArg: parsed.version ? `${parsed.ref}@${parsed.version}` : parsed.ref,
    ...(parsed.version ? { version: parsed.version } : {}),
  };
}

function splitExactNpmVersion(spec: string): { ref: string; version?: string } {
  const packageSeparator = spec.startsWith('@') ? spec.indexOf('/') : -1;
  const versionSeparator = spec.lastIndexOf('@');
  const hasVersionSeparator = versionSeparator > Math.max(0, packageSeparator);
  if (!hasVersionSeparator) return { ref: spec };
  const version = spec.slice(versionSeparator + 1);
  if (!isExactNpmVersion(version)) return { ref: spec };
  return { ref: spec.slice(0, versionSeparator), version };
}

function isAbsoluteFileSource(source: string): boolean {
  return source.startsWith('/') || /^[A-Za-z]:[/\\]/.test(source);
}

function isFileProtocolAbsoluteRef(source: string): boolean {
  return source.startsWith('/') || /^[A-Za-z]:/.test(source);
}

function isGithubShorthand(source: string): boolean {
  return /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+/.test(source);
}

type PluginSourceParser = {
  matches(source: string): boolean;
  parse(source: string): PluginSourceDescriptor;
};

const sourceParsers: PluginSourceParser[] = [
  {
    matches: (source) => source.startsWith('file:'),
    parse: (source) => {
      const p = stripFileSourceDecorators(source.slice(5));
      const ref = isFileProtocolAbsoluteRef(p) ? p : `${globalThis.process?.cwd?.() ?? '.'}/${p}`;
      return fileSourceDescriptor(ref);
    },
  },
  {
    matches: isAbsoluteFileSource,
    parse: (source) => fileSourceDescriptor(stripFileSourceDecorators(source)),
  },
  {
    matches: (source) => source.startsWith('github:'),
    parse: (source) => githubSourceDescriptor(source.slice(7)),
  },
  {
    matches: (source) => source.startsWith('git:'),
    parse: (source) => {
      throw new StorageError('unsafe_path', `Unsupported plugin source: ${scrubUnsafeSourceForLog(source)}`);
    },
  },
  {
    matches: (source) => source.startsWith('npm:'),
    parse: (source) => npmSourceDescriptor(source.slice(4)),
  },
  {
    matches: (source) => source.startsWith('https://') || source.startsWith('http://'),
    parse: (source) => {
      throw new StorageError('unsafe_path', `Unsupported plugin source: ${scrubUnsafeSourceForLog(source)}`);
    },
  },
  {
    matches: isGithubShorthand,
    parse: githubSourceDescriptor,
  },
];

export function parsePluginSource(source: string): PluginSourceDescriptor {
  return sourceParsers.find((parser) => parser.matches(source))?.parse(source) ?? npmSourceDescriptor(source);
}
