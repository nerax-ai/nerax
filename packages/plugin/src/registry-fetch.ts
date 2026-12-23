import { scrubSourceForLog } from './source/redaction';

export const defaultRemoteFetchTimeoutMs = 30_000;

function timeoutMessage(label: string): string {
  return /\btimed out\b/i.test(label) ? label : `${label} timed out`;
}

async function withAbortTimeout<T>(
  label: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  externalSignal?.throwIfAborted();
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(signal),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error(timeoutMessage(label)));
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } catch (error) {
    if (timedOut || (controller.signal.aborted && !externalSignal?.aborted)) {
      throw new Error(timeoutMessage(label));
    }
    if (externalSignal?.aborted) throw externalSignal.reason ?? error;
    if (isAbortError(error)) throw error;
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}

export async function fetchJsonWithTimeout<T>(
  url: string,
  timeoutMs = defaultRemoteFetchTimeoutMs,
  options: { headers?: HeadersInit; signal?: AbortSignal } = {},
): Promise<T> {
  return withAbortTimeout(`Fetch timed out: ${scrubSourceForLog(url)}`, timeoutMs, async (signal) => {
    const response = await fetch(url, { signal, headers: options.headers });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${scrubSourceForLog(url)}`);
    return (await response.json()) as T;
  }, options.signal);
}

export async function fetchArrayBufferWithTimeout(
  url: string,
  timeoutMs = defaultRemoteFetchTimeoutMs,
  maxBytes = 64 * 1024 * 1024,
  options: { headers?: HeadersInit; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; status: number; body?: ArrayBuffer }> {
  return withAbortTimeout(`Fetch timed out: ${scrubSourceForLog(url)}`, timeoutMs, async (signal) => {
    const response = await fetch(url, { signal, headers: options.headers });
    if (!response.ok) return { ok: false, status: response.status };
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('Plugin compressed-byte limit exceeded');
    const body = await readBoundedBody(response, maxBytes);
    return { ok: true, status: response.status, body };
  }, options.signal);
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<ArrayBuffer> {
  if (!response.body) return new ArrayBuffer(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Plugin compressed-byte limit exceeded');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}
