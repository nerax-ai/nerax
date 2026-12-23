import path from 'path';
import os from 'os';
import { normalizeAppName } from './path-safety';
import { createStorageDir } from './storage-dir';
import type { AppStorage } from './types';

export function createStorage(appName: string): AppStorage {
  const home = os.homedir();
  const safeAppName = normalizeAppName(appName);
  return {
    data: createStorageDir(path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), safeAppName)),
    config: createStorageDir(path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), safeAppName)),
    cache: createStorageDir(path.join(process.env.XDG_CACHE_HOME ?? path.join(home, '.cache'), safeAppName)),
    state: createStorageDir(path.join(process.env.XDG_STATE_HOME ?? path.join(home, '.local', 'state'), safeAppName)),
  };
}

const cache = new Map<string, AppStorage>();

export function getStorage(appName: string): AppStorage {
  if (!cache.has(appName)) cache.set(appName, createStorage(appName));
  return cache.get(appName)!;
}
