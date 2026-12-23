export interface LockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

export interface UpdateJSONOptions extends LockOptions {}

export interface StorageDir {
  readonly path: string;
  read(file: string): Promise<string | undefined>;
  write(file: string, content: string): Promise<void>;
  append(file: string, content: string, options?: LockOptions): Promise<void>;
  readJSON<T>(file: string): Promise<T | undefined>;
  writeJSON(file: string, data: unknown): Promise<void>;
  updateJSON<T>(
    file: string,
    defaultValue: T | (() => T | Promise<T>),
    updater: (current: T) => T | Promise<T>,
    options?: UpdateJSONOptions,
  ): Promise<T>;
  delete(file: string): Promise<void>;
  namespace(name: string): StorageDir;
}

export interface AppStorage {
  data: StorageDir;
  config: StorageDir;
  cache: StorageDir;
  state: StorageDir;
}
