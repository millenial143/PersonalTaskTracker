# Domain snapshot

This standalone crate is copied from committed `crates/domain` at repository commit 8088a4217237e1da7723da0bbf73b5c70be2047c.
The package version, edition and rust-version are explicit so no parent workspace is needed.

When the shared domain contract changes, copy its committed Cargo.toml and src/lib.rs here, replace inherited package fields with explicit values, then update the server lockfile and validate compatibility. Do not copy unrelated uncommitted changes.

The snapshot is mechanically renamed to `pts-domain` 0.8.0 for Personal Tracking System; task validation accepts both `pts.requires_user` and the legacy `ltt.requires_user` extension. IDs and serialized model versions are unchanged.
