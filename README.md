# OpenClaw WebDAV Storage Provider

[![CI](https://github.com/arubislander/openclaw-webdav-storage/actions/workflows/ci.yml/badge.svg)](https://github.com/arubislander/openclaw-webdav-storage/actions/workflows/ci.yml)
[![ClawHub](https://img.shields.io/badge/ClawHub-openclaw--webdav--storage-orange)](https://clawhub.ai/package/openclaw-webdav-storage)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-2026.11.12+-blueviolet)](https://docs.openclaw.ai)

Zero-dependency WebDAV storage provider for OpenClaw's named storage locations
(`storage.locations`). Works with Nextcloud, ownCloud, Radicale, Fastmail, or any
RFC 4918 DAV server that supports GET/PUT/HEAD/DELETE/PROPFIND/MKCOL with basic auth.

## Install

```bash
openclaw plugins install openclaw-webdav-storage
# or from npm
npm i -g openclaw-webdav-storage
```

## Configure

Add a location to your `~/.openclaw/openclaw.json`:

```json5
{
  storage: {
    locations: {
      myDav: {
        provider: "webdav",
        settings: {
          url: "https://drive.example.com/remote.php/dav/files/myuser/store",
          username: "myuser",
          password: { source: "env", provider: "default", id: "WEBDAV_PASSWORD" },
        },
        encryption: { passphrase: { source: "env", provider: "default", id: "OPENCLAW_STORAGE_PASSPHRASE" } },
      },
    },
  },
}
```

Then initialize and verify:

```bash
openclaw storage init myDav
openclaw storage test myDav
```

## Notes

- Parent collections are created automatically on first write (MKCOL).
- Bodies ≤ 32 MiB are buffered client-side before PUT (Sabre/Nextcloud reject
  streamed PUTs with explicit Content-Length); larger bodies stream with
  `duplex: half`.
- Core encryption (`encryption.passphrase`) is applied before upload; the server
  only ever sees ciphertext.
- Works for `openclaw backup create/verify` destinations, including scheduled
  offsite backups (`openclaw backup enable --to <name>`).

## Settings

| Key | Required | Meaning |
|---|---|---|
| `url` | yes | absolute http(s) URL of the DAV collection to use as the storage root |
| `username` | no | user for basic auth |
| `password` | with username | SecretRef ({source, provider, id}) |
| `prefix` | no | key prefix inside the DAV root |
