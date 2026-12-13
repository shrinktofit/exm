# @bsgames/exm

## 0.0.13

### Patch Changes

- c6d107f: Read extension identity only from static volix.extension.json during installation, preflight incoming Git identity with git show, and derive publication identity and version from the deployed JSON artifact. Validate only the metadata each operation consumes and never execute extension manifest modules. Move extension settings `exm.registry` and `exm.dependencies` into `volix.extension.json`. Projects without an extension manifest keep their EXM settings in `package.json`.

## 0.0.12

### Patch Changes

- abc7594: Add EXM-backed Changesets publishing with registry publish plans, reusable packed archives, and CLI command forwarding.

## 0.0.11

### Patch Changes

- 3032295: Use modern pnpm 12 deployment to preserve the workspace lockfile while retaining the hoisted dependency layout.

  Select the built-in pnpm deploy command even when a workspace defines its own deploy script.

## 0.0.10

### Patch Changes

- 9e6fbfd: Use the required manifest `vortex.extensionId` for registry publication and dependency identity while preserving the source package name. Registry dependency values now contain only versions or ranges; remove `exm.extensionId`, `exm.registryPackageName` and the old `exm:` dependency prefix. Validate installed manifests against dependency IDs for registry, npm, Git and local link sources.

## 0.0.9

### Patch Changes

- a6e4677: Track copied install state in project temp data so `exm install` and `exm update` rebuild stale `exm:` and `npm:` extension directories instead of trusting lock/spec matches alone.

## 0.0.8

### Patch Changes

- 541f16f: Support separate exm registry package names and runtime extension ids during publish.

## 0.0.7

### Patch Changes

- b814a29: Add `exm publish --registry <url>` to override package-level registry configuration.

## 0.0.6

### Patch Changes

- a16aaa2: Add observable install cache reuse and configurable cache root.

## 0.0.5

### Patch Changes

- ccecff7: Prepare exm CLI for npm publishing.
