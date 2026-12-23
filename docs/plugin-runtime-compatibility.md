# Runtime boundaries for plugin dependency version matching

Plugin dependency and `engines` version matching uses `semver` and does not depend on the `Bun` global. Both the CommonJS and ESM entry points of the same npm distribution support version matching and engine validation in Node. Ganyx's native Node Extension dependency composition uses the same implementation without platform patches.

The supported ranges remain exact versions, comparators, `^`, `~`, wildcards, space-separated intersections, and `||` unions. Empty ranges, tags, hyphen ranges, and other unsupported syntax are not automatically accepted just because the underlying library can parse them. Prereleases follow standard semver matching rules; invalid versions, including numeric components with leading zeroes, do not match and no longer receive the old Bun implementation's permissive treatment.

This is not cross-runtime certification of the entire optional installer. The toolchain and some installation helpers still use Bun; passing version checks does not imply that all supply-chain operations work in Node. Distribution tests install the actual tarball and validate the public API in separate Node CommonJS and ESM processes without a Bun global.
