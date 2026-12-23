export type StorageErrorCode = 'unsafe_path' | 'corrupt_json' | 'lock_timeout' | 'filesystem';

export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

export function toStorageError(code: StorageErrorCode, message: string, cause?: unknown): StorageError {
  if (cause instanceof StorageError) return cause;
  return new StorageError(code, message, cause);
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
