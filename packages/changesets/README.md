# EXM Changesets CLI

Changesets CLI 3 wrapped with EXM publication. The CLI handles `publish-plan`,
`pack` and `publish` and synchronizes extension manifests on `version`. It forwards
other commands to the original Changesets CLI included as a runtime dependency.

The Changesets@EXM Action uses the public `./cli` entry.

## Consumer configuration

The consumer only needs this package as its Changesets development tool. The
`exm-changesets`, `changeset` and `changesets` binaries use the same wrapper. An
extension declares `id` and `exm.registry` in `volix.extension.json`.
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

`init`, `add`, `status`, `pre` and other forwarded commands retain their original
arguments, stdio, environment, cwd and exit behavior.

Before running `version`, the wrapper checks that each workspace package's
`volix.extension.json`, if present, contains a JSON object. For regular releases,
workspaces with extension manifests must set `commit` to `false` in
`.changeset/config.json` (the default). Upstream automatic commits would run
before manifest updates, so the wrapper rejects that configuration before
changing files. `version --snapshot` disables automatic commits upstream and
can run with either setting. After a successful `version`, the wrapper copies
changed package versions into the corresponding manifests. Commit these updates
together with the package versions and changelogs.

- `publish-plan [-o|--output <file>]` emits `{ "version": 1, "plan": [...] }`.
  The plan contains dependency-ordered groups and the original publish/tag-only
  entry fields. `CHANGESETS_OUTPUT` is used when `--output` is absent.
- `pack --out-dir <dir> [--from-publish-plan <file>]` uses EXM deployment and its
  shared archive implementation. It writes `packages/<normalized-name>-<version>.tgz`
  and `publish-plan.json`, including the original SHA-256 integrity format.
- `publish [--from-pack-dir <dir>] [--no-git-tag]` publishes to EXM. A packed
  publication validates and uploads those exact archive bytes without deploying
  again. Without packed input, EXM performs deployment and packaging.
  In both cases the archive must match the workspace package name and version,
  extension ID and registry before the CLI uploads it. The source extension
  version must also match `package.json` before planning or recovering tags.
- When `CHANGESETS_OUTPUT` is set, `publish` appends the original newline-delimited
  `git-tag` events with `tag` and `packageName`. Tags follow Changesets naming:
  `<package-name>@<version>` in workspaces and `v<version>` for a single root package.
- Failures return a nonzero exit code. Successful publications before a failed
  dependency group still receive tags/events before the failure is returned.
  A retry recovers missing tags for already published versions without reuploading.
  Existing local/remote tags do not generate duplicate events.

Changesets `ignore` and private-package tagging configuration are respected.
Ordinary npm packages are never uploaded to EXM. Registry identity comes from
`volix.extension.json#id`, while plan names and output events retain the package name.
The original `access` and `tag` plan fields are retained for protocol compatibility;
they do not configure EXM authorization or create npm distribution channels.
EXM does not implement npm OTP, dist-tag overrides or provenance; npm-specific
`--otp` and `--tag` requests fail explicitly.

The compatibility target is the CLI 3 protocol used by the linked Action,
not every npm-specific capability of the original Changesets CLI.
