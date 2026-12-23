import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { normalizeContributionDescriptors, validateManifest, validateOptions, type ContributionDescriptor } from '../src/index';
import { invokeContributionBinding, type ContributionBinding } from '../src/contract/contribution';

describe('declarative contribution option validation', () => {
  const descriptor: ContributionDescriptor = {
    type: 'provider',
    id: 'search',
    executable: true,
    defaultOptions: { retries: 2 },
    schema: {
      fields: [
        { name: 'endpoint', type: 'string', required: true, default: 'https://example.test' },
        { name: 'retries', type: 'number', minimum: 1, maximum: 5 },
        { name: 'apiKey', type: 'string', secret: true },
      ],
    },
  };

  test('merges schema and descriptor defaults before validating and preserves secret markers', () => {
    const result = validateOptions(descriptor.schema, { apiKey: 'secret' }, descriptor.defaultOptions);

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ endpoint: 'https://example.test', retries: 2, apiKey: 'secret' });
    expect(result.secretFields).toEqual(['apiKey']);
  });

  test('prevents factory invocation when merged options are invalid', () => {
    let calls = 0;
    const binding: ContributionBinding = {
      type: 'provider',
      id: 'search',
      factory(options) {
        calls += 1;
        return options;
      },
    };

    expect(() => invokeContributionBinding(descriptor, binding, { retries: 0 })).toThrow('options.minimum');
    expect(calls).toBe(0);
  });

  test('passes host-owned context only after contribution options validate', () => {
    type HostContext = { instanceId: string; signal: AbortSignal };
    const controller = new AbortController();
    const binding: ContributionBinding<'provider', string, HostContext> = {
      type: 'provider',
      id: 'search',
      factory(options, host) {
        return `${host.instanceId}:${options.endpoint}:${host.signal.aborted}`;
      },
    };

    expect(
      invokeContributionBinding(
        descriptor,
        binding,
        { apiKey: 'secret' },
        {
          instanceId: 'primary',
          signal: controller.signal,
        },
      ),
    ).toBe('primary:https://example.test:false');
  });

  test('round-trips published and inline descriptors without losing validation behavior', () => {
    const published = { provider: [descriptor] };
    const roundTripped = JSON.parse(JSON.stringify(published));
    const normalized = normalizeContributionDescriptors(roundTripped);

    expect(normalized.ok).toBe(true);
    const restored = normalized.descriptors![0]!;
    expect(validateOptions(restored.schema, { retries: 6 }, restored.defaultOptions)).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: 'maximum', field: 'options.retries' })],
    });
    expect(restored.schema?.fields?.find((field) => field.name === 'apiKey')).toMatchObject({ secret: true });
  });

  test('rejects function-valued schema fields at runtime', () => {
    const result = validateManifest({
      manifestVersion: 1,
      id: 'function-schema',
      name: 'Function Schema',
      version: '1.0.0',
      runtime: { main: 'index.js' },
      config: {
        fields: [
          {
            name: 'mode',
            type: 'string',
            condition: () => true,
            validate: () => undefined,
          },
        ],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['unsupported_schema_field', 'unsupported_schema_field']),
    );
  });

  test('public schema types reject function-valued conditions and validators', () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-plugin-schema-types-'));
    const source = join(root, 'schema-contract.ts');
    const schemaModule = resolve(import.meta.dir, '../src/contract/schema.ts');
    try {
      writeFileSync(
        source,
        `import type { Schema } from ${JSON.stringify(schemaModule)};\n` +
          `const schema: Schema = { fields: [{ name: 'mode', type: 'string', condition: () => true, validate: () => undefined }] };\n` +
          `void schema;\n`,
        'utf8',
      );

      const result = Bun.spawnSync([
        'bunx',
        'tsc',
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

      expect(result.exitCode).not.toBe(0);
      expect(`${result.stdout.toString()}\n${result.stderr.toString()}`).toContain('condition');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
