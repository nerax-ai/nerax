# @nerax-ai/logger

Winston-free logging core for the Nerax ecosystem.

The package owns the small shared logging model: scoped loggers, structured
records, redaction, built-in sinks, noop fallback, and deterministic
flush/close. Applications own output policy. Libraries should accept an
injected logger or call `getLogger()` as a safe global/noop fallback.

## Runtime-Owned Output

```ts
import { createLogger } from '@nerax-ai/logger';

const log = createLogger({
  appName: 'my-app',
  level: 'debug',
  console: true,
  baseDir: '.my-app/logs',
  files: [
    { filename: 'app-%DATE%.log', level: 'info' },
    { filename: 'errors-%DATE%.log', level: 'error', format: 'json' },
  ],
});

log.scope('router').info('request started', { requestId: 'req-1' });
await log.flush();
await log.close();
```

`createLogger()` creates an independent managed logger. Its runtime owns sinks,
redaction, failure tracking, `flush()`, and `close()`.

## Library Fallback

```ts
import { getLogger, type Logger } from '@nerax-ai/logger';

export function createThing(logger: Logger = getLogger('my-library')) {
  logger.scope('worker').info('started');
}
```

Without a configured global runtime, `getLogger()` is noop: no console output,
file creation, or storage initialization. If a top-level app later configures a
global runtime, previously captured fallback loggers route to it dynamically.

## Project Global Runtime

```ts
import {
  createLoggerRuntime,
  getLogger,
  setGlobalLoggerRuntime,
} from '@nerax-ai/logger';

const runtime = createLoggerRuntime({
  appName: 'my-cli',
  console: false,
  baseDir: '.my-cli/logs',
  files: [{ filename: 'cli-%DATE%.log', level: 'debug' }],
});

setGlobalLoggerRuntime(runtime);

getLogger('my-cli').info('ready');
await runtime.flush();
```

Use global runtime configuration only in runtime owners such as CLI, server,
TUI, or tests. Lower-level packages should consume `Logger`, `getLogger`, and
`noopLogger`, not configure sinks.

## TUI-Safe Logging

```ts
const log = createLogger({
  appName: 'cortx',
  console: false,
  baseDir: '.cortx/logs',
  files: [{ filename: 'tui-%DATE%.log', level: 'debug' }],
});
```

Omitting console sinks keeps terminal UI output clean while preserving file or
memory diagnostics.

## Built-In Sinks

```ts
import {
  createConsoleSink,
  createJsonlFileSink,
  createMemorySink,
  createTextFileSink,
} from '@nerax-ai/logger';
```

Built-ins cover noop, memory/test, console, text file, and JSONL file output.
File sinks support `%DATE%` filenames, level filtering, deterministic append,
explicit local lock timeout/stale-lock policy, `maxSize` rotation, `maxFiles`
count retention, and `maxAgeDays` age retention. Stale lock recovery is opt-in through file config; by
default file sinks time out rather than steal a possibly live lock. They
intentionally do not recreate a full logging framework, remote transport,
collector, database, or audit/event store.

## Config

| Option          | Type               | Default  | Description                                      |
| --------------- | ------------------ | -------- | ------------------------------------------------ |
| `appName`       | `string`           | —        | Runtime tag and optional storage-based file root |
| `level`         | `LogLevel`         | `'info'` | Runtime minimum level                            |
| `console`       | `boolean`          | `true`   | Add a console sink                               |
| `consoleFormat` | `'text' \| 'json'` | `'text'` | Console record format                            |
| `baseDir`       | `string`           | —        | Base directory for configured file sinks         |
| `files`         | `FileLogConfig[]`  | `[]`     | Text/JSONL file sinks                            |
| `sinks`         | `LogSink[]`        | `[]`     | Custom sinks                                     |
| `redactKeys`    | `(string \| RegExp)[]` | common secret keys | Runtime redaction keys              |
| `failurePolicy` | `LogFailurePolicy` | `'record'` | Sink failure behavior                         |

If `files` are configured and `baseDir` is omitted, `appName` resolves the file
root from `@nerax-ai/storage` state. Noop/global fallback does not touch
storage.

`FileLogConfig` supports `maxSize`, `maxFiles`, `maxAgeDays`, `lockTimeoutMs`,
and `lockStaleMs` for first-party local file coordination. `maxFiles` is the
number of rotated files to retain; `maxAgeDays` removes matching log files older
than that many days. `lockTimeoutMs` applies to rotation/retention and append
locks. `lockStaleMs` enables explicit stale lock recovery and should be used only
when the runtime owner accepts the risk of recovering old local lock files.

Text output escapes control characters in namespace, message, inspected context,
and error text so one log record cannot forge additional text lines. JSONL keeps
the original structured values for machine readers.
