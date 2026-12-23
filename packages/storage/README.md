# @nerax-ai/storage

Local-first storage directories and safe file primitives for Nerax applications.

Storage manages state, configuration, cache, and file data. It is intentionally
not a database abstraction: applications own database engines, schemas,
migrations, transactions, and queries.

## Usage

```ts
import { createStorage, getStorage } from '@nerax-ai/storage';

const storage = getStorage('my-app'); // singleton per app name
const fresh = createStorage('my-app'); // uncached instance
```

App names are identities, not paths. They must be a single portable segment
using letters, numbers, `.`, `_`, or `-`, and must start with a letter or
number. Path separators, traversal, URL-like syntax, whitespace padding, and
other special characters are rejected with `StorageError` code `unsafe_path`.

## Directories

| Property         | XDG Variable      | Default Path           | Use for                                  |
| ---------------- | ----------------- | ---------------------- | ---------------------------------------- |
| `storage.config` | `XDG_CONFIG_HOME` | `~/.config/<app>`      | User-editable config such as `app.json`  |
| `storage.data`   | `XDG_DATA_HOME`   | `~/.local/share/<app>` | Plugin data, exports, backups, app files |
| `storage.cache`  | `XDG_CACHE_HOME`  | `~/.cache/<app>`       | Disposable downloads and derived data    |
| `storage.state`  | `XDG_STATE_HOME`  | `~/.local/state/<app>` | Logs, sessions, runtime state            |

## API

Each directory exposes the same safe file API:

```ts
await storage.config.read('settings.json'); // string | undefined
await storage.config.write('settings.json', 'content');
await storage.config.readJSON<MyConfig>('settings.json'); // MyConfig | undefined
await storage.config.writeJSON('settings.json', config);
await storage.config.delete('settings.json');
```

Writes use a same-directory temporary file followed by rename, and JSON parse
errors throw `StorageError` with `code: 'corrupt_json'`. Missing files still
return `undefined`.

## JSON Updates

Use `updateJSON` for read-modify-write flows so concurrent local processes do
not trivially lose each other's updates.

```ts
interface Settings {
  providers: string[];
}

const provider = 'openai';

await storage.config.updateJSON<Settings>('settings.json', { providers: [] }, (current) => ({
  ...current,
  providers: [...current.providers, provider],
}));

await storage.config.updateJSON<Settings>(
  'settings.json',
  { providers: [] },
  (current) => current,
  { timeoutMs: 10_000 },
);
```

The update runs under a per-document local lock and writes through the durable
write path. Pass lock settings as the optional fourth argument so default
objects remain shape-agnostic. `timeoutMs` covers both same-process queue wait
and filesystem lock acquisition. `staleMs` is explicit opt-in recovery for
stale local lock files; by default storage will time out rather than steal a
possibly live lock. Corrupt JSON is treated as a hard error by default.

## Namespaces

Use `namespace()` to create scoped directory views without hand-building path
strings. A namespace creates its directory before returning, so `.path` can be
passed to libraries that need an existing directory.

```ts
const pluginStore = storage.data.namespace('plugins').namespace('@scope/plugin');
await pluginStore.writeJSON('state.json', { enabled: true });

const sessions = storage.state.namespace('sessions');
await sessions.writeJSON('sess_123.json', metadata);
```

Namespace and file keys must be relative and contained under their current
storage scope. Absolute paths, `.` or `..` segments, Windows absolute paths, and
symlink parent escapes are rejected with `StorageError` code `unsafe_path`.
Namespace segments may contain letters, numbers, `.`, `_`, `@`, and `-`;
unsupported characters are rejected instead of rewritten so namespaces cannot
collide silently.

## Append

Use `append()` for local line-oriented history files such as session timelines,
task events, lifecycle notes, and diagnostics.

```ts
await storage.state.namespace('events').append(
  'history.jsonl',
  `${JSON.stringify(event)}\n`,
  { timeoutMs: 10_000 },
);
```

Append is a storage primitive only. Higher-level packages define event schemas,
retention, audit meaning, and display. It uses the same local lock options as
`updateJSON`; stale lock reclaim remains explicit through `staleMs`.

## Raw Paths

`.path` remains available for intentional interop with libraries that need a
directory path:

```ts
const dbPath = `${storage.data.namespace('database').path}/app.sqlite`;
```

Storage only provides the directory convention here. The app owns the database
connection, schema, migrations, locking, and transactions.
