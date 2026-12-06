# EXM Changesets CLI

Changesets CLI 3 wrapped with EXM publication. The CLI handles `publish-plan`,
`pack` and `publish`; every other command is forwarded unchanged to the original
Changesets CLI included as a runtime dependency.

This package is currently developed through a local link. It has not been
published. The linked Action and consumer fixtures use its public `./cli` entry.

## Consumer configuration

The consumer only needs this package as its Changesets development tool. The
`exm-changesets`, `changeset` and `changesets` binaries use the same wrapper. An
extension keeps its normal `vortex.extensionId` and `exm.registry` fields.
Registry authentication uses the existing npm configuration read by EXM.
For private extensions, enable `privatePackages.version` in Changesets config.

```json
{
  "scripts": {
    "release": "node --run build && exm-changesets publish"
  }
}
```

The Changesets Action uses its normal `publish-script: node --run release`.
Without that option, the root Action does not publish. This CLI does not own
build hooks or silently build extensions.

## Commands and contracts

`init`, `add`, `version`, `status`, `pre` and other upstream commands retain
their original arguments, stdio, environment, cwd and exit behavior. Both paths
continue to use `.changeset`; no separate EXM changeset directory is introduced.

- `publish-plan [-o|--output <file>]` emits `{ "version": 1, "plan": [...] }`.
  The plan contains dependency-ordered groups and the original publish/tag-only
  entry fields. `CHANGESETS_OUTPUT` is used when `--output` is absent.
- `pack --out-dir <dir> [--from-publish-plan <file>]` uses EXM deployment and its
  shared archive implementation. It writes `packages/<normalized-name>-<version>.tgz`
  and `publish-plan.json`, including the original SHA-256 integrity format.
- `publish [--from-pack-dir <dir>] [--no-git-tag]` publishes to EXM. A packed
  publication validates and uploads those exact archive bytes without deploying
  again. Without packed input, EXM performs deployment and packaging.
- When `CHANGESETS_OUTPUT` is set, `publish` appends the original newline-delimited
  `git-tag` events with `tag` and `packageName`. Tags follow Changesets naming:
  `<package-name>@<version>` in workspaces and `v<version>` for a single root package.
- Failures return a nonzero exit code. Successful publications before a failed
  dependency group still receive tags/events before the failure is returned.
  Existing local/remote tags do not generate duplicate events.

Changesets `ignore` and private-package tagging configuration are respected.
Ordinary npm packages are never uploaded to EXM. Registry identity comes from
`vortex.extensionId`, while plan names and output events retain the package name.
The original `access` and `tag` plan fields are retained for protocol compatibility;
they do not configure EXM authorization or create npm distribution channels.
EXM does not implement npm OTP, dist-tag overrides or provenance; npm-specific
`--otp` and `--tag` requests fail explicitly.

The compatibility target is the CLI 3 protocol used by the linked Action,
not every npm-specific capability of the original Changesets CLI.
