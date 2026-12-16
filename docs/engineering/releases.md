# Release channels

The [release-cos workflow](../../.github/workflows/release-cos.yml) builds and distributes Nightly prereleases and Stable releases.

Before either channel is updated, the workflow's lineage guard reads the current
version from `cz-cli.ai`. If that host is unavailable, the guard queries GitHub
Releases and logs a warning. It selects the highest published, non-draft release
from the same channel whose version is lower than the incoming version, across
all result pages. The incoming release tag already exists when a tag-triggered
workflow runs, so local tags cannot establish which version was published.
The release workflow checks out all tags to read each version's opencode baseline.
If GitHub cannot provide a prior release, the guard fails.

## Nightly

A push of a tag named `dev-vX.Y.Z.<suffix>` triggers the workflow. The tag can be lightweight or annotated. For manual dispatch, pass the existing tag as the `version` input and select a ref whose commit matches the tag. The workflow checks that the tag resolves to the run's `GITHUB_SHA` and verifies the release lineage.

Automated maintenance uses timestamped lightweight tags on commits already merged to `main` after `cz-test` passes at the exact commit. Choose a version newer than the one currently published on the Nightly channel.

GitHub marks the release as a prerelease. Nightly publishes to its own channel and leaves the Stable pointer and default installer unchanged. After the workflow succeeds, verify the versioned COS manifest, the installer's `--version` path, and the archive SHA-256.

## Stable

Stable releases use `vX.Y.Z` and follow the authorized manual release process. The workflow builds for multiple platforms, publishes to COS, updates the default installation channel, and creates a GitHub Release.

## POSIX installer

The generated POSIX bootstrap skips the archive download for a matching `cz-cli --version` only when every file in `CLICKZETTA_RUNTIME_ASSETS` exists beside the resolved native executable. For the official npm launcher on PATH, the bootstrap uses the launcher's installed platform resolver to locate that executable. In Git Bash, MSYS2, and Cygwin, it recognizes npm's global and local shell shim layouts and uses `cygpath` when available to translate Windows paths. It follows executable symlinks because the runtime loads assets beside `process.execPath`.

If the bootstrap cannot confirm a complete same-version installation, it downloads the archive, verifies its checksum when a verifier is available, extracts it, and runs `setup.sh` at the configured `INSTALL_DIR` (default `$HOME/.local/bin`). During this repair, setup atomically replaces a destination symlink to a file with the staged archive executable, leaving the symlink's former target intact. The bootstrap reports when an earlier PATH entry still selects a different installation.
