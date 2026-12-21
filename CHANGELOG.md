# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.0.0] - 2026-12-21

### ⚠ BREAKING

- The OS keychain is now accessed through
  [`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node) instead of
  `keytar`. **Linux users must store their password again and sign in again**:
  keytar saved Secret Service items with the attributes `service` + `account`,
  while `@napi-rs/keyring` looks them up by `service` + `username`, so the
  entries 2.x saved (the iCloud password and the session-encryption key) cannot
  be read by 3.0.0. See *Migrating from 2.x* below.

### Changed

- Replaced `keytar` (archived, runs an install script, pulls in the
  unmaintained `prebuild-install` → `tar-fs` → `tar-stream` chain) with
  `@napi-rs/keyring` `^2.1.3`, which ships prebuilt binaries as per-platform
  optional dependencies and has no install script. Nothing is compiled at
  install time, npm >= 12 needs no `install-scripts` approval, and Linux no
  longer needs a system libsecret (a running Secret Service is still needed).
  The `allowScripts` entry for keytar and the CI steps that installed libsecret
  are gone.
- Storage layout per platform: **macOS** uses the same Keychain items as 2.x
  (service + account). **Windows** uses keytar's credential target name,
  `<service>/<Apple ID>`, and keytar's credential blob format (the raw UTF-8
  bytes of the secret, not the library's default UTF-16), so 2.x entries are
  kept. The Windows compatibility is derived from both libraries' source and
  has not been verified on a Windows machine. **Linux** uses the Secret
  Service only: jsicloud pins that store, so a missing Secret Service raises
  `PyiCloudKeychainUnavailableException` instead of silently falling back to
  the in-memory kernel keyring, whose entries are lost on reboot.
- `PyiCloudKeychainUnavailableException` messages no longer give keytar advice
  (`npm install-scripts approve keytar`, libsecret). They now explain a missing
  prebuilt binary for the platform (or omitted optional dependencies), or a
  missing Secret Service on Linux, and still name `password` / `--password`,
  `encryptionKeyFile` / `--encryption-key-file <path>` and `encrypt: false` /
  `--no-encrypt`.
- The `jsicloud` CLI checks the session-encryption key before it asks for the
  password, so a default (encrypted) interactive run without a usable keychain
  stops with exit code 2 before prompting.

### Added

- `PyiCloudSessionKeyMissingException` (a `PyiCloudSessionDecryptionException`):
  `IcloudAuthService.create` throws it when the persisted session files are
  encrypted but the keychain has no session-encryption key for the account. It
  is raised **before** a new key would be generated, so the keychain and the
  files are left unchanged, and it lists the files in `.files`. Before, a new
  key was generated and stored, and the run (and every later one) failed with
  a bare "Failed to decrypt the session file". The CLI reports it and exits
  with code 2.
- `IcloudAuthService.encryptedSessionFiles(accountName, cookieDir?)` and
  `SessionStore.encryptedFiles(dir, name)` list an account's encrypted session
  files without decrypting them.

### Migrating from 2.x

- **macOS:** nothing to do.
- **Windows:** nothing to do; stored passwords and session keys are kept
  (derived from both libraries' source; not verified on Windows).
- **Linux:** the password and session key that 2.x stored are not visible to
  3.0.0. The first run that finds the encrypted session left by 2.x stops with
  `PyiCloudSessionKeyMissingException` (CLI: exit code 2, naming the files),
  before signing in. Either:
  - delete those files and sign in again, which needs two-factor
    authentication; or
  - keep the session by passing the old key as a key file. The 2.x entries are
    still in your Secret Service, so with `secret-tool` (package
    `libsecret-tools`) `(umask 077; secret-tool lookup service
    jsicloud://session-encryption-key account <Apple ID> > icloud.key)` writes
    it to an owner-only file for `--encryption-key-file icloud.key` /
    `encryptionKeyFile` (this recovery step is untested).

  Then store the password again: the CLI offers "Save password in keyring?"
  after an interactive sign-in, or call `SecretsService.storePasswordInKeyring`.
  Once migrated, `secret-tool clear service <service> account <Apple ID>`
  removes the leftover 2.x items (services `pyicloud://icloud-password` and
  `jsicloud://session-encryption-key`).

## [2.2.0] - 2026-12-21

### Changed

- `keytar` is loaded lazily, on the first OS-keychain call, instead of when
  jsicloud is imported. A keytar whose native binary was never built (npm >= 12
  blocks dependency install scripts unless approved) or that cannot load
  (e.g. no libsecret on Linux) no longer crashes `require('jsicloud')`. Callers
  that pass `password` and an `encryptionKeyFile` (or `encrypt: false`) never
  load it. Keychain calls that do need it now fail at that call (not at import)
  with the new `PyiCloudKeychainUnavailableException` (a `PyiCloudException`,
  original error in `cause`) explaining the fix. This includes
  `IcloudAuthService.create` when encryption is on (the default) and no
  `encryptionKeyFile` is given.
- A keytar that loads but whose secret store rejects the call (typically
  headless Linux with no Secret Service on D-Bus: "The name
  org.freedesktop.secrets was not provided by any .service files") now also
  raises `PyiCloudKeychainUnavailableException` instead of a plain `Error`. An
  empty keychain is still `PyiCloudNoStoredPasswordAvailableException`.
- `SecretsService.getPassword` prompts for the password in an interactive
  session when the keychain is unavailable, as it already did for an empty one.
- The `jsicloud` CLI no longer needs the keychain when it is not used: with
  `--password` plus `--no-encrypt` or `--encryption-key-file <path>` it signs
  in even when the keychain is unusable (the "Save password in keyring?" offer
  and the stale-password cleanup are skipped then), when it cannot read a
  password it says why before "No password supplied", and
  `--delete-from-keyring` warns and carries on. With encryption on (the default)
  and no `--encryption-key-file`, the session key lives in the keychain, so the
  CLI stops with exit code 2 and names those two flags instead of failing with a
  raw keychain error.
- Upgraded `tough-cookie` 4 → 6, which ships its own TypeScript types
  (`@types/tough-cookie` is no longer needed). Cookie files saved by earlier
  versions load unchanged. The `CookieJar` and `Cookie` types in the public
  typings (`SessionStore.jar`, `IcloudHttpService.getAllCookies()`) now come
  from tough-cookie 6. jsicloud never exported `CookieJar.Serialized`; this
  only affects your own code that used `@types/tough-cookie` types such as
  `CookieJar.Serialized` (now `SerializedCookieJar`). Minor tough-cookie 6
  behaviour differences: Secure cookies are now sent to `http://localhost`, and
  calendar-invalid Expires dates (e.g. 31 Feb) now yield a session cookie.

### Security

- Upgraded `uuid` 9 → 11.1.1 (uuid ≤ 10 is deprecated; fixes
  [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq)).
  jsicloud only calls `v1()`/`v4()` without a buffer, so the advisory was not
  reachable, but scanners flagged it.

### Fixed

- Sign-in errors Apple returns as `serviceErrors` / `service_errors`
  (`[{ code, message }]`, typically on a 4xx reply) are now raised. Before, a
  `403` on `signin/complete` for a locked account (`-20209`) was ignored, and
  the sign-in carried on with the old session token as if it had succeeded.
  Numeric-string codes become numbers, so Apple's real wrong-2FA-code reply
  (`400`, `"-21669"`) now makes `validate2faCode` return `false`.
- `PyiCloudFailedLoginException` messages name the actual failure: a locked
  account says so (with the iForgot link), `-20101` keeps
  `Invalid email/password combination.`, and anything else, such as a `503`,
  reads `Sign-in failed.` followed by Apple's reason, instead of blaming the
  password.
- A `2xx` `signin/init` reply that isn't the SRP payload now fails with
  `Unexpected signin/init response (HTTP <status>, <content-type>)` instead of
  `Unsupported SRP protocol: undefined`.

## [2.1.1] - 2026-12-20

### Fixed

- Sign-in sends the `X-Apple-Frame-Id` header (same value as
  `X-Apple-OAuth-State`) on the idmsa auth requests. Since 2026-12-11 Apple
  answers `signin/init` with `503 Service Temporarily Unavailable` without it,
  which surfaced as `PyiCloudFailedLoginException: Invalid email/password
  combination`, so no fresh sign-in or 2FA code request could succeed.

## [2.1.0] - 2026-06-04

### Changed

- Upgraded NestJS 10 → 11 (`@nestjs/common`, `@nestjs/core`, `@nestjs/testing`).
  No source changes — the library uses only `@nestjs/common` DI + `Logger`. This
  also clears the `@nestjs/core` injection and transitive `file-type` DoS
  advisories. NestJS 11 requires Node >= 20 (already satisfied by the >= 22 floor).

## [2.0.0] - 2026-06-04

### Fixed

- CLI diagnostics no longer pollute stdout. The library's logs are routed to
  **stderr** and silenced by default, so `jsicloud --json` (and `--list`) emit
  only the data on stdout — e.g. `jsicloud --json > devices.json` is now clean.
  Pass `-v`/`--verbose` to print diagnostic logs (still to stderr).

### Changed

- **BREAKING: minimum Node is now `>=22`** (was `>=18`). Upgraded
  `http-cookie-agent` 6→8, `axios-cookiejar-support` 5→7, and `commander` 12→15,
  all of which require Node 22+ (commander recommends 22.12+). Node 18 and 20 are
  end-of-life; CI and the publish workflow now run on Node 22. The test runner
  transpiles these now-ESM-only dependencies via ts-jest.

## [1.1.0] - 2026-06-04

### Added

- **Encryption at rest** for the persisted session (`.session`) and cookie jar
  (`.cookies.json`) files, using AES-256-GCM. Enabled by default. The key is
  resolved from an explicit base64 key file (`encryptionKeyFile`), else the OS
  keychain, else a freshly generated key that is stored in the keychain. New
  options `encrypt` and `encryptionKeyFile`; new CLI flags `--no-encrypt` and
  `-k, --encryption-key-file`; new public exports `SessionCipher`,
  `SessionKeyService`, and the `PyiCloudSessionDecryptionException` error.
- `AppleDevice.locate({ attempts?, intervalMs? })` — actively locates a Find My
  iPhone device and polls until a fresh fix arrives, instead of returning the
  stale cached position.

### Changed

- The default session/cookie directory moved from the shared system temp
  directory to a durable per-user state directory (`$XDG_STATE_HOME` /
  `~/Library/Application Support` / `%LOCALAPPDATA%`, with a temp-dir fallback
  when headless), created with mode `0o700`; the token files inside are now
  written with mode `0o600`. Existing plaintext session files are migrated to
  the encrypted format transparently, with no re-login required.
- CLI `--locate` now polls for a fresh location fix before printing, rather than
  showing the stale (`isOld`) position from the first refresh.
- CLI `--json` combined with `--device <id>` now emits the single matching
  device object (or `null` when nothing matched) instead of a one-element array.

### Security

- The Find My iPhone `--outputfile` filename is sanitized (reduced to a basename
  with a safe character set) to prevent path traversal (CWE-22) from a
  device-supplied name.

## [1.0.0] - 2026-06-03

### Added

- Initial release: a NestJS / TypeScript port of Python `pyicloud`. Apple ID
  authentication via SRP with 2FA (HSA2) / 2SA (HSA1) and session trust, and
  clients for iCloud Drive, Photos, Find My iPhone, Account
  (devices / family / storage), Calendar, Contacts, and Reminders. Includes the
  Find My iPhone command-line tool and npm publishing via GitHub OIDC Trusted
  Publishing.

[Unreleased]: https://github.com/zeynalnia/icloudjs/compare/v3.0.0...HEAD
[3.0.0]: https://github.com/zeynalnia/icloudjs/compare/v2.2.0...v3.0.0
[2.2.0]: https://github.com/zeynalnia/icloudjs/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/zeynalnia/icloudjs/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/zeynalnia/icloudjs/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/zeynalnia/icloudjs/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/zeynalnia/icloudjs/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/zeynalnia/icloudjs/releases/tag/v1.0.0
