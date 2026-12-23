import { afterEach, describe, expect, it } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';

const roots: string[] = [];
const packageRoot = resolve(import.meta.dir, '..');
const distRoot = join(packageRoot, 'dist');
const removedRuntimeExports = [
  'Fiber', 'ServiceGraph', 'EventComposer', 'SupplyCatalog', 'readManifestFile',
  'applyDesiredStateCommit', 'applyPluginLock', 'authorizeSupplySource', 'createPluginLock',
  'installSupplyCandidate', 'lockFromSupplyState', 'migrateLegacyState', 'preflightSupplyCandidate',
  'prepareSupplyPluginDependencies', 'resolveDependencySource', 'sanitizeConfiguration',
  'sanitizeTerminalSummary', 'validateSupplySource', 'defineExtensionPoint', 'ExtensionPointRegistry',
  'defineManifest', 'validatePluginPackage', 'scaffoldPlugin', 'generateExtensionPointDocs',
];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('@nerax-ai/plugin distribution', () => {
  it('installs tarballs by package name and compiles and activates real author fixtures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-packed-consumer-'));
    roots.push(root);
    const dependencies: Record<string, string> = {};
    for (const name of ['storage', 'logger', 'plugin']) {
      const archive = join(root, `${name}.tgz`);
      expectProcessSuccess(
        Bun.spawnSync([process.execPath, '--no-env-file', 'pm', 'pack', '--filename', archive, '--ignore-scripts', '--quiet'], {
          cwd: resolve(packageRoot, '..', name),
        }),
        `pack ${name}`,
      );
      dependencies[`@nerax-ai/${name}`] = `file:${archive}`;
    }
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ private: true, type: 'module', dependencies, overrides: dependencies }),
    );
    expectProcessSuccess(
      Bun.spawnSync([process.execPath, '--no-env-file', 'install', '--ignore-scripts'], { cwd: root }),
      'clean tarball install',
    );
    expectProcessSuccess(
      Bun.spawnSync([process.execPath, '--no-env-file', 'install', '--frozen-lockfile', '--ignore-scripts'], { cwd: root }),
      'frozen tarball reinstall',
    );
    expect(existsSync(join(root, 'node_modules/@nerax-ai/plugin/src'))).toBe(false);
    for (const mode of ['commonjs', 'module']) {
      const load = mode === 'module' ? "await import('@nerax-ai/plugin')" : "require('@nerax-ai/plugin')";
      const loadContracts = mode === 'module' ? "await import('@nerax-ai/plugin/contracts')" : "require('@nerax-ai/plugin/contracts')";
      expectProcessSuccess(
        Bun.spawnSync(
          [
            'node',
            `--input-type=${mode}`,
            '-e',
            `const api=${load};if(typeof api.PluginRegistry!=='function'||typeof api.definePlugin!=='function')process.exit(2);` +
              `if(typeof Bun!=='undefined')throw Error('Expected a real Node process without Bun');` +
              `if(!api.satisfiesRange('1.2.3','^1.0.0')||api.satisfiesRange('2.0.0','^1.0.0'))throw Error('Broken dependency matching');` +
              `api.assertPluginCompatible({manifestVersion:1,id:'node.host',name:'Node',version:'1.0.0',runtime:{main:'index.js'},engines:{plugin:'^1.0.0',host:{agent:'~2.1.0'}}},{host:{agent:'2.1.3'}});` +
              `const contracts=${loadContracts};` +
              `for(const name of ['isJsonValue','validateSchemaDefinition','isValidPluginId','ManagerAuthorizationError'])if(api[name]!==contracts[name])throw Error('Duplicated contract: '+name);` +
              `if(!(new contracts.ManagerAuthorizationError('read') instanceof api.ManagerAuthorizationError))throw Error('Error identity mismatch');` +
              `if(contracts.isValidPluginId('../unsafe')||!contracts.isValidPluginId('@safe/plugin'))throw Error('Invalid ID contract');` +
              `for(const name of ${JSON.stringify(removedRuntimeExports)})if(name in api)throw Error('Unexpected root export: '+name);` +
              `for(const path of ['@nerax-ai/plugin/src/runtime/fiber','@nerax-ai/plugin/dist/runtime/fiber','@nerax-ai/plugin/supply/limits']){` +
              `try{${mode === 'module' ? 'await import(path)' : 'require(path)'};throw Error('Internal path available: '+path);}` +
              `catch(error){if(error.code!=='ERR_PACKAGE_PATH_NOT_EXPORTED')throw error;}}`,
          ],
          { cwd: root },
        ),
        `installed Node ${mode}`,
      );
    }
    cpSync(join(import.meta.dir, 'fixtures/packed-author'), join(root, 'author'), { recursive: true });
    cpSync(join(import.meta.dir, 'fixtures/mock-plugin'), join(root, 'mock'), { recursive: true });
    cpSync(join(import.meta.dir, 'fixtures/packed-contracts.ts'), join(root, 'contracts.ts'));
    writeFileSync(join(root, 'browser.ts'), `
      import { isJsonValue, validateSchemaDefinition, isValidPluginId, ManagerAuthorizationError } from '@nerax-ai/plugin/contracts';
      export { isJsonValue, validateSchemaDefinition, isValidPluginId, ManagerAuthorizationError };
    `);
    const browser = await Bun.build({ entrypoints: [join(root, 'browser.ts')], target: 'browser' });
    expect(browser.success).toBe(true);
    const browserCode = await browser.outputs[0]!.text();
    for (const forbidden of ['@nerax-ai/storage', '@nerax-ai/logger', 'PluginRegistry', 'FilesystemPluginSource', 'child_process', 'async_hooks']) {
      expect(browserCode).not.toContain(forbidden);
    }
    expect(browserCode).toContain('ManagerAuthorizationError');
    expectProcessSuccess(
      Bun.spawnSync(
        [
          process.execPath,
          '--no-env-file',
          resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
          '--noEmit',
          '--strict',
          '--skipLibCheck',
          '--moduleResolution',
          'bundler',
          '--module',
          'ESNext',
          '--target',
          'ES2022',
          join(root, 'author/index.ts'),
          join(root, 'mock/index.ts'),
          join(root, 'contracts.ts'),
          join(root, 'browser.ts'),
        ],
        { cwd: root },
      ),
      'packed author declarations',
    );
    writeFileSync(
      join(root, 'verify.ts'),
      `
      import { strict as assert } from 'node:assert';
      import { join } from 'node:path';
      import { createFilesystemPluginRegistry, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
      const registry = createFilesystemPluginRegistry({ appName: 'packed-test', runtimeDomainId: 'packed',
        secretsBackend: new MemoryPluginSecretsBackend('packed'), installDependencies: false,
        runtimeCacheDir: join(process.cwd(), 'node_modules/.runtime') });
      const controller = new AbortController();
      const host = { instanceId: 'instance', signal: controller.signal, abort: reason => controller.abort(reason), dispose() {} };
      let service;
      try {
        await registry.start();
        for (const name of ['author', 'mock']) {
          const result = await registry.install('file:' + join(process.cwd(), name), { enabled: true });
          assert.equal(result.accepted, true);
          assert.equal((await result.operation.wait()).status, 'succeeded');
        }
        const lease = await registry.resolveContribution('packed-author', 'command', 'hello');
        assert.equal(lease.candidateFingerprint, (await registry.getCatalogEntry('packed-author')).candidateFingerprint);
        assert.equal(typeof lease.candidateFingerprint, 'string');
        assert.ok(lease.candidateFingerprint.length > 0);
        assert.equal(Reflect.set(lease, 'candidateFingerprint', 'forged'), false);
        assert.deepEqual(await lease.invoke({}, host), { id: 'hello' });
        assert.deepEqual(await (await registry.resolveContribution('@test/mock-plugin', 'widget', 'mock-widget')).invoke({}, host), { id: 'instance', name: 'Mock Widget' });
        service = await (await registry.resolveContribution('@test/mock-plugin', 'service', 'mock-service')).invoke({}, host);
        assert.equal(service.run(), 'ok');
        const removed = await registry.uninstall('@test/mock-plugin');
        assert.equal(removed.accepted, true);
        assert.equal((await removed.operation.wait()).status, 'succeeded');
        assert.equal(service.run(), 'disposed');
      } finally { await registry.close(); }
      assert.equal(service.run(), 'disposed');
    `,
    );
    const env = {
      ...process.env,
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_STATE_HOME: join(root, 'state'),
    };
    expectProcessSuccess(
      Bun.spawnSync([process.execPath, '--no-env-file', 'verify.ts'], { cwd: root, env }),
      'packed filesystem lifecycle',
    );
  }, 60_000);

  it('loads the package from CommonJS and ESM without exposing removed runtime APIs', () => {
    const commonJs = Bun.spawnSync([
      'node',
      '-e',
      `const api=require(${JSON.stringify(join(distRoot, 'index.js'))});` +
        `if(typeof api.PluginRegistry!=='function'||typeof api.definePlugin!=='function'||typeof api.scrubSourceForLog!=='function')process.exit(2);` +
        `if('packPluginPackage' in api||'PluginInstance' in api||'PluginManager' in api||'acquireWriterLease' in api||'fingerprintCandidate' in api||'invokeContributionBinding' in api)process.exit(3);` +
        `if('getInstance' in api.PluginRegistry||'create' in api.PluginRegistry.prototype)process.exit(4);`,
    ]);
    expectProcessSuccess(commonJs, 'CommonJS package smoke');

    const esm = Bun.spawnSync([
      'node',
      '--input-type=module',
      '-e',
      `const api=await import(${JSON.stringify(pathToFileURL(join(distRoot, 'index.mjs')).href)});` +
        `if(typeof api.PluginRegistry!=='function'||typeof api.definePlugin!=='function'||typeof api.scrubSourceForLog!=='function')process.exit(2);` +
        `if('packPluginPackage' in api||'PluginManager' in api||'ManagerOperationStore' in api||'getInstance' in api.PluginRegistry)process.exit(3);`,
    ]);
    expectProcessSuccess(esm, 'ESM package smoke');
  });

  it('compiles the simple plugin, service, and host resolver paths against generated declarations', () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-plugin-declarations-'));
    roots.push(root);
    const source = join(root, 'consumer.ts');
    writeFileSync(
      source,
      `import { PluginRegistry, createServiceToken, definePlugin, defineEvent, type FiberRuntimeContext, type ContributionDescriptor, type ContributionHostContext } from ${JSON.stringify(join(distRoot, 'index'))};\n` +
        `const token=createServiceToken<{ value: string }>('example.service');\n` +
        `const plugin=definePlugin({manifest:{manifestVersion:1,id:'typed.plugin',name:'Typed',version:'1.0.0',runtime:{main:'index.js'},services:{provided:[token.id]},contributes:{command:[{id:'hello',executable:true}]}},setup(ctx){ctx.provide(token,{value:'ok'});ctx.bind({type:'command',id:'hello',factory:()=> 'ok'});}});\n` +
        `const descriptor: ContributionDescriptor={type:'command',id:'hello',executable:true};\n` +
        `declare const registry: PluginRegistry;\n` +
        `const controller=new AbortController();\n` +
        `const hostContext: ContributionHostContext<string>={signal:controller.signal,abort:(reason)=>controller.abort(reason),dispose:()=>{}};\n` +
        `async function resolve(){const lease=await registry.resolveContribution('typed.plugin','command','hello');return lease.invoke({},hostContext);}\n` +
        `void descriptor;void resolve;\n` +
        `void plugin;\n` +
        `declare const ctx: FiberRuntimeContext;\n` +
        `const changed=defineEvent<{id:string}>({id:'changed',mode:'signal'});\n` +
        `const find=defineEvent<string,number>({id:'find',mode:'first'});\n` +
        `const transform=defineEvent<string>({id:'transform',mode:'pipeline'});\n` +
        `ctx.on(changed,(input,signal)=>{void input.id;void signal;},{id:'observer'});\n` +
        `ctx.on(find,()=>undefined,{id:'lookup'});\n` +
        `ctx.on(transform,(value)=>value.toUpperCase(),{id:'upper',priority:1});\n` +
        `const result:Promise<number|undefined>=ctx.dispatch(find,'key');\n` +
        `const text:Promise<string>=ctx.dispatch(transform,'input');\n` +
        `const maybe:{value:string}|undefined=ctx.optional(token);\n` +
        `ctx.effect(()=>()=>{});ctx.effect(async()=>()=>{});\n` +
        `// @ts-expect-error event input is typed\nctx.dispatch(changed,42);\n` +
        `// @ts-expect-error pipeline must preserve payload type\nctx.on(transform,()=>123,{id:'invalid'});\n` +
        `// @ts-expect-error first must return declared result type\nctx.on(find,()=> 'bad',{id:'invalid'});\n` +
        `// @ts-expect-error setup must return void or cleanup\nctx.effect(()=>42);\n` +
        `// @ts-expect-error stable listener identity is required\nctx.on(changed,()=>{});\n` +
        `// @ts-expect-error singleton API was removed\nPluginRegistry.getInstance();\n` +
        `// @ts-expect-error generic instance lifecycle was removed\nregistry.create('command','typed.plugin/hello','instance');\n`,
      'utf8',
    );
    const result = Bun.spawnSync([
      process.execPath,
      '--no-env-file',
      resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--moduleResolution',
      'bundler',
      '--module',
      'ESNext',
      '--target',
      'ES2022',
      source,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(`${result.stdout.toString()}\n${result.stderr.toString()}`);
    }
    expect(result.exitCode).toBe(0);
  });

  it('keeps removed declarations and stale build modules out of the clean distribution', () => {
    const declarations = readFileSync(join(distRoot, 'index.d.ts'), 'utf8');
    for (const removed of [
      'PluginInstance',
      'PluginLifecycleEvent',
      'PackedPluginPackage',
      'packPluginPackage',
      'getExistingInstance',
      'rollbackVersion',
      'PluginManager',
      'ManagerOperationStore',
      'acquireWriterLease',
      'candidateAuthorizationRequest',
      'fingerprintCandidate',
      'invokeContributionBinding',
      'PluginCandidateRepository',
      'definePluginContract',
      'collectPluginBindings',
      'CollectedPluginBindings',
    ]) {
      expect(declarations).not.toContain(removed);
    }
    for (const staleModule of ['catalog.d.ts', 'state.d.ts', 'registry-lifecycle.d.ts', 'lifecycle/controller.d.ts']) {
      expect(existsSync(join(distRoot, staleModule))).toBe(false);
    }
    for (const deletedModule of ['extension-point', 'dependency-installer']) {
      for (const extension of ['.d.ts', '.js', '.mjs']) {
        expect(existsSync(join(distRoot, deletedModule + extension))).toBe(false);
      }
    }
    const sourceOptions = readFileSync(join(distRoot, 'supply/filesystem-source.d.ts'), 'utf8');
    expect(sourceOptions).not.toContain('limits');
    expect(sourceOptions).not.toContain('SupplyResourceLimits');
  });
});

function expectProcessSuccess(result: ReturnType<typeof Bun.spawnSync>, label: string): void {
  if (result.exitCode === 0) return;
  throw new Error(
    `${label} failed with exit code ${result.exitCode}\n` +
      `${result.stdout?.toString() ?? ''}\n${result.stderr?.toString() ?? ''}`,
  );
}
