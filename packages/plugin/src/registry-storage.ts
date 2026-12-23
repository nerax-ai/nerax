import type { StorageDir } from '@nerax-ai/storage';
import type { PluginSecretScope, PluginSecretsBackend, SecretRef } from './contract/secret';
import { createSecretRevision } from './contract/secret';
import type { PluginSecrets, PluginSettings, PluginStorage } from './types';

interface FileSecretRevision {
  value: string;
}

interface FileSecretScopeState {
  currentRevision?: string;
  revisions: Record<string, FileSecretRevision>;
}

interface FileSecretsState {
  schemaVersion: 1;
  scopes: Record<string, FileSecretScopeState>;
}

export class MemoryPluginStorage implements PluginStorage {
  private data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

export class MemoryPluginSecrets implements PluginSecrets {
  private data = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.data.get(key);
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

export class MemoryPluginSecretsBackend implements PluginSecretsBackend {
  readonly #values = new Map<string, string>();
  readonly #current = new Map<string, SecretRef>();

  constructor(readonly backendId: string) {
    if (!backendId.trim()) throw new Error('Secret backend id is required');
  }

  async prepare(scope: PluginSecretScope, value: string): Promise<SecretRef> {
    const ref = Object.freeze({ backend: this.backendId, name: scope.field, revision: createSecretRevision() });
    this.#values.set(secretKey(scope, ref), value);
    return ref;
  }

  async set(scope: PluginSecretScope, value: string): Promise<void> {
    const ref = await this.prepare(scope, value);
    this.#current.set(scopeKey(scope), ref);
  }

  async resolve(scope: PluginSecretScope, ref: SecretRef): Promise<string | undefined> {
    assertSecretScope(scope, ref, this.backendId);
    return this.#values.get(secretKey(scope, ref));
  }

  async current(scope: PluginSecretScope): Promise<string | undefined> {
    const ref = this.#current.get(scopeKey(scope));
    return ref ? this.#values.get(secretKey(scope, ref)) : undefined;
  }

  async currentRef(scope: PluginSecretScope): Promise<SecretRef | undefined> {
    const ref = this.#current.get(scopeKey(scope));
    return ref ? structuredClone(ref) : undefined;
  }

  async delete(scope: PluginSecretScope, ref: SecretRef): Promise<void> {
    assertSecretScope(scope, ref, this.backendId);
    const key = secretKey(scope, ref);
    this.#values.delete(key);
    if (this.#current.get(scopeKey(scope))?.revision !== ref.revision) return;
    this.#current.delete(scopeKey(scope));
  }

  async deleteAll(scope: PluginSecretScope): Promise<void> {
    const prefix = `${scopeKey(scope)}\0`;
    for (const key of [...this.#values.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.#values.delete(key);
    }
    this.#current.delete(scopeKey(scope));
  }
}

export class FilePluginSecretsBackend implements PluginSecretsBackend {
  readonly #file: string;

  constructor(
    readonly backendId: string,
    readonly runtimeDomainId: string,
    private readonly dir: StorageDir,
    options: { file?: string } = {},
  ) {
    if (!backendId.trim()) throw new Error('Secret backend id is required');
    if (!runtimeDomainId.trim()) throw new Error('Secret backend runtimeDomainId is required');
    this.#file = options.file ?? 'secrets.json';
  }

  prepare(scope: PluginSecretScope, value: string): Promise<SecretRef> {
    return this.#write(scope, value, false);
  }

  async set(scope: PluginSecretScope, value: string): Promise<void> {
    await this.#write(scope, value, true);
  }

  async #write(scope: PluginSecretScope, value: string, publish: boolean): Promise<SecretRef> {
    this.#assertScope(scope);
    const ref = Object.freeze({ backend: this.backendId, name: scope.field, revision: createSecretRevision() });
    await this.#update((state) => {
      const key = persistedScopeKey(scope);
      const current = state.scopes[key] ?? { revisions: {} };
      current.revisions[ref.revision] = { value };
      if (publish) current.currentRevision = ref.revision;
      state.scopes[key] = current;
      return state;
    });
    return ref;
  }

  async resolve(scope: PluginSecretScope, ref: SecretRef): Promise<string | undefined> {
    this.#assertScope(scope);
    assertSecretScope(scope, ref, this.backendId);
    return (await this.#read()).scopes[persistedScopeKey(scope)]?.revisions[ref.revision]?.value;
  }

  async current(scope: PluginSecretScope): Promise<string | undefined> {
    this.#assertScope(scope);
    const current = (await this.#read()).scopes[persistedScopeKey(scope)];
    return current?.currentRevision ? current.revisions[current.currentRevision]?.value : undefined;
  }

  async currentRef(scope: PluginSecretScope): Promise<SecretRef | undefined> {
    this.#assertScope(scope);
    const current = (await this.#read()).scopes[persistedScopeKey(scope)]?.currentRevision;
    return current ? { backend: this.backendId, name: scope.field, revision: current } : undefined;
  }

  async delete(scope: PluginSecretScope, ref: SecretRef): Promise<void> {
    this.#assertScope(scope);
    assertSecretScope(scope, ref, this.backendId);
    await this.#update((state) => {
      const key = persistedScopeKey(scope);
      const current = state.scopes[key];
      const revision = current?.revisions[ref.revision];
      if (!current || !revision) return state;
      delete current.revisions[ref.revision];
      if (current.currentRevision === ref.revision) {
        current.currentRevision = undefined;
      }
      if (Object.keys(current.revisions).length === 0) delete state.scopes[key];
      return state;
    });
  }

  async deleteAll(scope: PluginSecretScope): Promise<void> {
    this.#assertScope(scope);
    await this.#update((state) => {
      delete state.scopes[persistedScopeKey(scope)];
      return state;
    });
  }

  async #read(): Promise<FileSecretsState> {
    const state = await this.dir.readJSON<unknown>(this.#file);
    return state === undefined ? emptyFileSecretsState() : parseFileSecretsState(state);
  }

  async #update(updater: (state: FileSecretsState) => FileSecretsState): Promise<void> {
    await this.dir.updateJSON<unknown>(this.#file, emptyFileSecretsState, (state) =>
      updater(parseFileSecretsState(state)),
    );
  }

  #assertScope(scope: PluginSecretScope): void {
    if (scope.runtimeDomainId !== this.runtimeDomainId) {
      throw new Error('Secret scope does not belong to this runtime domain');
    }
  }
}

export class FilePluginStorage implements PluginStorage, PluginSettings {
  private readonly dir: StorageDir;
  private readonly file = 'state.json';

  constructor(dir: StorageDir) {
    this.dir = dir;
  }

  private async read() {
    return (await this.dir.readJSON<Record<string, unknown>>(this.file)) ?? {};
  }

  async get<T>(key: string): Promise<T | undefined> {
    return (await this.read())[key] as T | undefined;
  }

  async set<T>(key: string, value: T): Promise<void> {
    await this.dir.updateJSON<Record<string, unknown>>(this.file, {}, (data) => ({
      ...data,
      [key]: value,
    }));
  }

  async delete(key: string): Promise<void> {
    await this.dir.updateJSON<Record<string, unknown>>(this.file, {}, (data) => {
      const next = { ...data };
      delete next[key];
      return next;
    });
  }
}

function scopeKey(scope: PluginSecretScope): string {
  return `${scope.runtimeDomainId}\0${scope.pluginId}\0${scope.field}`;
}

function secretKey(scope: PluginSecretScope, ref: SecretRef): string {
  return `${scopeKey(scope)}\0${ref.revision}`;
}

function persistedScopeKey(scope: PluginSecretScope): string {
  return JSON.stringify([scope.runtimeDomainId, scope.pluginId, scope.field]);
}

function emptyFileSecretsState(): FileSecretsState {
  return { schemaVersion: 1, scopes: {} };
}

function parseFileSecretsState(value: unknown): FileSecretsState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Corrupt plugin secrets state');
  const state = value as Partial<FileSecretsState>;
  if (state.schemaVersion !== 1 || !state.scopes || typeof state.scopes !== 'object' || Array.isArray(state.scopes)) {
    throw new Error('Corrupt plugin secrets state');
  }
  for (const scope of Object.values(state.scopes)) {
    if (!scope || typeof scope !== 'object' || !scope.revisions || typeof scope.revisions !== 'object') {
      throw new Error('Corrupt plugin secrets state');
    }
    if (scope.currentRevision !== undefined && typeof scope.currentRevision !== 'string') {
      throw new Error('Corrupt plugin secrets state');
    }
    for (const revision of Object.values(scope.revisions)) {
      if (!revision || typeof revision !== 'object' || typeof revision.value !== 'string') {
        throw new Error('Corrupt plugin secrets state');
      }
    }
    if (scope.currentRevision && !scope.revisions[scope.currentRevision]) {
      throw new Error('Corrupt plugin secrets state');
    }
  }
  return state as FileSecretsState;
}

function assertSecretScope(scope: PluginSecretScope, ref: SecretRef, backendId: string): void {
  if (ref.backend !== backendId || ref.name !== scope.field)
    throw new Error('SecretRef does not match its scoped backend');
}
