import { describe, expect, test } from 'bun:test';
import * as api from '../src/index';

describe('public author and host boundary', () => {
  test('does not expose internal machines or obsolete author wrappers', () => {
    for (const name of [
      'Fiber', 'ServiceGraph', 'EventComposer', 'SupplyCatalog', 'readManifestFile',
      'applyDesiredStateCommit', 'applyPluginLock', 'authorizeSupplySource', 'createPluginLock',
      'installSupplyCandidate', 'lockFromSupplyState', 'migrateLegacyState', 'preflightSupplyCandidate',
      'prepareSupplyPluginDependencies', 'resolveDependencySource', 'sanitizeConfiguration',
      'sanitizeTerminalSummary', 'validateSupplySource', 'defineExtensionPoint', 'ExtensionPointRegistry',
      'defineManifest', 'validatePluginPackage', 'scaffoldPlugin', 'generateExtensionPointDocs',
    ]) expect(Object.hasOwn(api, name)).toBe(false);
  });

  test('keeps the author, host, state, and diagnostic contracts', () => {
    for (const name of [
      'definePlugin', 'runPluginFixtureHost', 'PluginRegistry', 'EffectScope', 'createServiceToken',
      'defineEvent', 'ServiceGraphError', 'EventComposerError', 'RuntimeContextRevokedError',
      'FilesystemPluginSource', 'normalizeSupplyState', 'createDesiredPluginState',
    ]) expect(typeof api[name as keyof typeof api]).toBe('function');
  });
});
