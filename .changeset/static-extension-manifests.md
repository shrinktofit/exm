---
"@bsgames/exm": patch
"@bsgames/exm-changesets": patch
---

Read extension identity only from static volix.extension.json during installation, preflight incoming Git identity with git show, and derive publication identity and version from the deployed JSON artifact. Validate only the metadata each operation consumes and never execute extension manifest modules. Move extension settings `exm.registry` and `exm.dependencies` into `volix.extension.json`. Projects without an extension manifest keep their EXM settings in `package.json`.
