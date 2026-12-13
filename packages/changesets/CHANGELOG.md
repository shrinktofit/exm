# @bsgames/exm-changesets

## 0.0.3

### Patch Changes

- c6d107f: Read extension identity only from static volix.extension.json during installation, preflight incoming Git identity with git show, and derive publication identity and version from the deployed JSON artifact. Validate only the metadata each operation consumes and never execute extension manifest modules. Move extension settings `exm.registry` and `exm.dependencies` into `volix.extension.json`. Projects without an extension manifest keep their EXM settings in `package.json`.
- Updated dependencies [c6d107f]
  - @bsgames/exm@0.0.13

## 0.0.2

### Patch Changes

- abc7594: Add EXM-backed Changesets publishing with registry publish plans, reusable packed archives, and CLI command forwarding.
- Updated dependencies [abc7594]
  - @bsgames/exm@0.0.12
