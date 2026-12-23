import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { PluginManager } from '../src/manager/reconciler';
import type { CandidateSource } from '../src/manager/candidate';
import { acquireWriterLease, WriterLeaseConflictError, WriterLeaseSecurityError } from '../src/manager/writer-lease';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin manager writer lease', () => {
  test('fails a second writer closed while allowing read-only observation with no loop', async () => {
    const leaseRoot = mkdtempSync(join(tmpdir(), 'nerax-manager-lease-'));
    roots.push(leaseRoot);
    const runtimeDomainId = 'shared';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    const candidateSource: CandidateSource = {
      runtimeDomainId,
      loadCandidate: async () => ({ setup() {} }),
    };
    const base = {
      runtimeDomainId,
      store,
      leaseRoot,
      candidateSource,
    };
    const first = new PluginManager(base);
    const second = new PluginManager(base);
    const observer = new PluginManager({ ...base, readOnly: true });
    await first.start();
    await expect(second.start()).rejects.toBeInstanceOf(WriterLeaseConflictError);
    await observer.start();
    expect(observer.isReconciling).toBe(false);
    await observer.close();
    await first.close();

    const successor = new PluginManager(base);
    await successor.start();
    await successor.close();
  });

  test('rejects symlink paths, reclaims incomplete leases, and never fences a live owner by heartbeat age', () => {
    const leaseRoot = mkdtempSync(join(tmpdir(), 'nerax-manager-lease-security-'));
    roots.push(leaseRoot);
    const namespace = 'secured';
    const leasePath = join(resolve(leaseRoot), `${createHash('sha256').update(namespace).digest('hex')}.writer`);
    const target = mkdtempSync(join(tmpdir(), 'nerax-manager-lease-target-'));
    roots.push(target);
    symlinkSync(target, leasePath);
    expect(() => acquireWriterLease(leaseRoot, namespace, { heartbeatMs: 5, staleMs: 10 })).toThrow(
      WriterLeaseSecurityError,
    );
    rmSync(leasePath, { force: true });

    mkdirSync(leasePath);
    const old = new Date(Date.now() - 60_000);
    utimesSync(leasePath, old, old);
    const recovered = acquireWriterLease(leaseRoot, namespace, { heartbeatMs: 5, staleMs: 10 });
    recovered.release();

    mkdirSync(leasePath);
    writeFileSync(
      join(leasePath, 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        processIdentity: 'test-live-process',
        token: 'reused-pid',
        runtimeDomainId: namespace,
        acquiredAt: Date.now() - 60_000,
        heartbeatAt: Date.now() - 60_000,
      }),
    );
    expect(() =>
      acquireWriterLease(leaseRoot, namespace, {
        heartbeatMs: 5,
        staleMs: 10,
        processIdentity: (pid) => (pid === process.pid ? 'test-live-process' : undefined),
      }),
    ).toThrow(WriterLeaseConflictError);
  });

  test('enforces the lease across a real subprocess and recovers after process death', async () => {
    const leaseRoot = mkdtempSync(join(tmpdir(), 'nerax-manager-lease-process-'));
    roots.push(leaseRoot);
    const moduleUrl = pathToFileURL(resolve(process.cwd(), 'packages/plugin/src/manager/writer-lease.ts')).href;
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { acquireWriterLease } from ${JSON.stringify(moduleUrl)}; acquireWriterLease(${JSON.stringify(leaseRoot)}, 'process-shared', { heartbeatMs: 5, staleMs: 1000 }); setInterval(() => {}, 1000); console.log('ready');`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      const reader = child.stdout.getReader();
      const ready = await reader.read();
      expect(new TextDecoder().decode(ready.value)).toContain('ready');
      expect(() => acquireWriterLease(leaseRoot, 'process-shared')).toThrow(WriterLeaseConflictError);
    } finally {
      child.kill();
      await child.exited;
    }
    const successor = acquireWriterLease(leaseRoot, 'process-shared', { heartbeatMs: 5, staleMs: 1000 });
    successor.release();
  });

  test('rejects network filesystems and aborts a stale Manager when ownership is lost', async () => {
    const leaseRoot = mkdtempSync(join(tmpdir(), 'nerax-manager-lease-loss-'));
    roots.push(leaseRoot);
    expect(() => acquireWriterLease(leaseRoot, 'network-domain', { filesystemType: () => 'nfs' })).toThrow(
      WriterLeaseSecurityError,
    );

    const runtimeDomainId = 'lease-loss-domain';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'lease-loss',
          manifest: {
            manifestVersion: 1,
            id: 'lease-loss',
            name: 'Lease loss',
            version: '1.0.0',
            runtime: { main: 'index.ts' },
          },
          enabled: true,
        }),
      ],
    });
    let setupStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      setupStarted = resolveStarted;
    });
    let candidateAborted = false;
    const candidateSource = testCandidateSource(runtimeDomainId, async () => ({
      setup(ctx) {
        setupStarted();
        return new Promise<void>((resolveSetup) =>
          ctx.signal.addEventListener(
            'abort',
            () => {
              candidateAborted = true;
              resolveSetup();
            },
            { once: true },
          ),
        );
      },
    }));
    const managerOptions = {
      runtimeDomainId,
      store,
      leaseRoot,
      candidateSource,
      reconcileIntervalMs: 0,
      cleanupGraceMs: 50,
      writerLeaseOptions: {
        heartbeatMs: 5,
        staleMs: 50,
        processIdentity: () => 'lease-loss-process',
      },
    };
    const manager = new PluginManager(managerOptions);
    await manager.start();
    const events = await manager.subscribe({ afterCursor: 0 });
    const reconciliation = manager.reconcileOnce();
    await started;
    const leasePath = join(leaseRoot, `${createHash('sha256').update(runtimeDomainId).digest('hex')}.writer`);
    rmSync(leasePath, { recursive: true, force: true });
    for (let attempt = 0; attempt < 20 && !candidateAborted; attempt++) await Bun.sleep(5);
    expect(candidateAborted).toBe(true);
    expect(manager.isReconciling).toBe(false);
    await reconciliation.catch(() => undefined);
    await expect(manager.mutate({ remove: ['lease-loss'] })).rejects.toThrow('lease was lost');

    let leaseLossEvent: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
      const delivery = await events.next();
      if (!delivery.done && delivery.value.type === 'event' && delivery.value.value.outcome === 'writer_lease_lost') {
        leaseLossEvent = delivery.value.value;
        break;
      }
    }
    expect(leaseLossEvent).toMatchObject({
      kind: 'diagnostic',
      managerEpoch: manager.managerEpoch,
      affectedPluginIds: ['lease-loss'],
      outcome: 'writer_lease_lost',
    });
    await events.return();
    await manager.close();

    const successor = new PluginManager(managerOptions);
    await successor.start();
    await successor.close();
  });
});
