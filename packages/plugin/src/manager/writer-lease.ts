import { createHash, randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'fs';
import { join, resolve } from 'path';

const defaultHeartbeatMs = 5_000;
const defaultStaleMs = 30_000;
const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

interface WriterLeaseOwner {
  pid: number;
  processIdentity: string;
  token: string;
  runtimeDomainId: string;
  acquiredAt: number;
  heartbeatAt: number;
}

export interface WriterLeaseOptions {
  heartbeatMs?: number;
  staleMs?: number;
  filesystemType?(root: string): string;
  processIdentity?(pid: number): string | undefined;
}

export class WriterLeaseConflictError extends Error {
  constructor(
    readonly runtimeDomainId: string,
    readonly leasePath: string,
  ) {
    super(`A reconciliation writer already holds runtime domain: ${runtimeDomainId}`);
    this.name = 'WriterLeaseConflictError';
  }
}

export class WriterLeaseSecurityError extends Error {
  constructor(
    readonly unsafePath: string,
    message = `Unsafe writer lease path: ${unsafePath}`,
  ) {
    super(message);
    this.name = 'WriterLeaseSecurityError';
  }
}

export class WriterLeaseLostError extends Error {
  constructor(
    readonly runtimeDomainId: string,
    readonly leasePath: string,
  ) {
    super(`Reconciliation writer lease was lost: ${runtimeDomainId}`);
    this.name = 'WriterLeaseLostError';
  }
}

export interface WriterLease {
  readonly runtimeDomainId: string;
  readonly path: string;
  readonly signal: AbortSignal;
  assertOwned(): void;
  release(): void;
}

export function acquireWriterLease(
  root: string,
  runtimeDomainId: string,
  options: WriterLeaseOptions = {},
): WriterLease {
  if (!runtimeDomainId.trim()) throw new Error('runtimeDomainId is required');
  const heartbeatMs = positiveInteger(options.heartbeatMs ?? defaultHeartbeatMs, 'heartbeatMs');
  const staleMs = positiveInteger(options.staleMs ?? defaultStaleMs, 'staleMs');
  if (heartbeatMs >= staleMs) throw new Error('heartbeatMs must be less than staleMs');

  const leaseRoot = resolve(root);
  mkdirSync(leaseRoot, { recursive: true, mode: 0o700 });
  assertDirectory(leaseRoot);
  assertLocalFilesystem(leaseRoot, options.filesystemType);
  const leasePath = join(leaseRoot, `${createHash('sha256').update(runtimeDomainId).digest('hex')}.writer`);
  const token = randomUUID();
  const identify = options.processIdentity ?? readProcessIdentity;
  const processIdentity = identify(process.pid);
  if (!processIdentity) throw new WriterLeaseSecurityError(leaseRoot, 'Cannot establish local process identity');

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(leasePath, { mode: 0o700 });
      const now = Date.now();
      const owner: WriterLeaseOwner = {
        pid: process.pid,
        processIdentity,
        token,
        runtimeDomainId,
        acquiredAt: now,
        heartbeatAt: now,
      };
      writeOwner(leasePath, owner);
      return createLease(owner, leasePath, heartbeatMs);
    } catch (error) {
      if (!isAlreadyExists(error)) {
        safeRemoveIncompleteLease(leasePath, token);
        throw error;
      }
      assertDirectory(leasePath);
      const owner = readOwner(leasePath);
      if (!isStale(leasePath, owner, staleMs, identify)) {
        throw new WriterLeaseConflictError(runtimeDomainId, leasePath);
      }
      reclaimStaleLease(leasePath);
    }
  }
  throw new WriterLeaseConflictError(runtimeDomainId, leasePath);
}

function createLease(owner: WriterLeaseOwner, leasePath: string, heartbeatMs: number): WriterLease {
  let released = false;
  let lost = false;
  const controller = new AbortController();
  const markLost = () => {
    if (lost) return;
    lost = true;
    controller.abort(new WriterLeaseLostError(owner.runtimeDomainId, leasePath));
  };
  const heartbeat = setInterval(() => {
    try {
      const current = readOwner(leasePath);
      if (!current || current.token !== owner.token || current.processIdentity !== owner.processIdentity) {
        throw new WriterLeaseLostError(owner.runtimeDomainId, leasePath);
      }
      owner.heartbeatAt = Date.now();
      writeOwner(leasePath, owner);
    } catch {
      markLost();
      clearInterval(heartbeat);
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  return {
    runtimeDomainId: owner.runtimeDomainId,
    path: leasePath,
    signal: controller.signal,
    assertOwned() {
      if (released || lost) throw new WriterLeaseLostError(owner.runtimeDomainId, leasePath);
      const current = readOwner(leasePath);
      if (!current || current.token !== owner.token || current.processIdentity !== owner.processIdentity) {
        markLost();
        clearInterval(heartbeat);
        throw controller.signal.reason;
      }
    },
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      const current = readOwner(leasePath);
      if (!lost && current?.token === owner.token) removeLeaseDirectory(leasePath);
    },
  };
}

function writeOwner(leasePath: string, owner: WriterLeaseOwner): void {
  assertDirectory(leasePath);
  const temporary = join(leasePath, `.owner-${owner.token}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    writeFileSync(descriptor, JSON.stringify(owner), 'utf8');
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, join(leasePath, 'owner.json'));
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporary, { force: true });
  }
}

function readOwner(leasePath: string): WriterLeaseOwner | undefined {
  try {
    assertDirectory(leasePath);
    const ownerPath = join(leasePath, 'owner.json');
    const descriptor = openSync(ownerPath, constants.O_RDONLY | noFollow);
    try {
      if (!fstatSync(descriptor).isFile()) throw new WriterLeaseSecurityError(ownerPath);
      const raw: unknown = JSON.parse(readFileSync(descriptor, 'utf8'));
      return isOwner(raw) ? raw : undefined;
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof WriterLeaseSecurityError) throw error;
    return undefined;
  }
}

function isStale(
  leasePath: string,
  owner: WriterLeaseOwner | undefined,
  staleMs: number,
  identify: (pid: number) => string | undefined,
): boolean {
  if (!owner) return Date.now() - statSync(leasePath).mtimeMs > staleMs;
  if (!processExists(owner.pid)) return true;
  const identity = identify(owner.pid);
  return identity !== undefined && identity !== owner.processIdentity;
}

function reclaimStaleLease(leasePath: string): void {
  assertDirectory(leasePath);
  const quarantine = `${leasePath}.stale-${randomUUID()}`;
  renameSync(leasePath, quarantine);
  removeLeaseDirectory(quarantine);
}

function safeRemoveIncompleteLease(leasePath: string, token: string): void {
  try {
    const owner = readOwner(leasePath);
    if (!owner || owner.token === token) removeLeaseDirectory(leasePath);
  } catch {
    // A path not proven to be ours is never removed.
  }
}

function removeLeaseDirectory(leasePath: string): void {
  assertDirectory(leasePath);
  rmSync(leasePath, { recursive: true, force: true });
}

function assertDirectory(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new WriterLeaseSecurityError(path);
}

function isOwner(raw: unknown): raw is WriterLeaseOwner {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  return (
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.processIdentity === 'string' &&
    value.processIdentity.length > 0 &&
    typeof value.token === 'string' &&
    typeof value.runtimeDomainId === 'string' &&
    typeof value.acquiredAt === 'number' &&
    Number.isFinite(value.acquiredAt) &&
    typeof value.heartbeatAt === 'number' &&
    Number.isFinite(value.heartbeatAt)
  );
}

function readProcessIdentity(pid: number): string | undefined {
  if (!processExists(pid)) return undefined;
  // Self and peer probes must use the same OS identity format; a JS time origin
  // cannot be compared to /proc start ticks or ps start times from another writer.
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closing = stat.lastIndexOf(')');
      const fields = stat.slice(closing + 2).split(' ');
      return `linux:${pid}:${fields[19]}`;
    }
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return started ? `${process.platform}:${pid}:${started}` : undefined;
  } catch {
    return undefined;
  }
}

function assertLocalFilesystem(root: string, override?: (root: string) => string): void {
  const type = override?.(root) ?? filesystemType(root);
  if (/^(?:nfs|smb|smbfs|cifs|afpfs|webdav|ceph|afs)$/i.test(type)) {
    throw new WriterLeaseSecurityError(root, `Writer leases require a local non-network filesystem: ${type}`);
  }
}

function filesystemType(root: string): string {
  if (process.platform === 'darwin') {
    try {
      return execFileSync('stat', ['-f', '%T', root], { encoding: 'utf8' }).trim();
    } catch {
      return 'unknown';
    }
  }
  const type = Number(statfsSync(root).type);
  const network = new Map<number, string>([
    [0x6969, 'nfs'],
    [0x517b, 'smb'],
    [0xff534d42, 'cifs'],
    [0x5346414f, 'afs'],
    [0x00c36400, 'ceph'],
  ]);
  return network.get(type) ?? `local:${type}`;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isMissingProcess(error);
  }
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function isAlreadyExists(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === 'EEXIST';
}

function isMissingProcess(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === 'ESRCH';
}
