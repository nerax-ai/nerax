# nerax-ai

Core infrastructure packages for building extensible AI applications.

## Build from GitHub

Use Bun 1.3.14. Start in an empty directory. Keep the repositories next to each other: local workspace references use these directory names. This builds from source without installing private registry packages.

~~~sh
git clone https://github.com/nerax-ai/nerax.git
(cd nerax && bun install --frozen-lockfile && bun run build)
cd nerax
bun run test
~~~

## Packages

| Package                                   | Description                      |
| ----------------------------------------- | -------------------------------- |
| [`@nerax-ai/storage`](./packages/storage) | XDG-compliant file storage       |
| [`@nerax-ai/logger`](./packages/logger)   | Scoped logger with file rotation |
| [`@nerax-ai/plugin`](./packages/plugin)   | Plugin control plane and runtime |

## Documentation

- [Foundation summary](./docs/README.md)
- [Plugin system refactor: complete before-and-after comparison](./docs/explainers/2026-08-15-nerax-plugin-runtime-foundation-modification-explainer.md)
- Package README files document package-level usage.

## Development

```sh
bun install
bun run build   # build all packages
bun run test    # build then test
bun run lint    # type-check all packages
```

## Contributing

See the [contribution guide](CONTRIBUTING.md) for language, commit, and release conventions.

## License and reporting

[MIT](LICENSE) for original code. See [third-party notices](THIRD_PARTY.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).
