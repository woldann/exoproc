# exoproc-utils

Zero-dependency shared utilities for the Exoproc ecosystem:

- **Errors (`errors.ts`)**: `ExoprocError` base class used across Exoproc packages.
- **Address Access Map (`address-access.ts`)**: `AddressAccessMap` and `globalAddressAccess` for global, PID-scoped, and fail-closed module-scoped address tracking.
- **Cache Paths (`cache.ts`)**: Persistent OS cache directory resolution.
- **Binary Dependency Downloader (`downloader.ts`)**: Silent, checksum-verified on-demand download and ZIP extraction (via `Bun.Archive` + `node:zlib` sync fallback).
