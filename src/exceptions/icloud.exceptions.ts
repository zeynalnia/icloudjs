/**
 * Library exceptions — TypeScript port of `pyicloud/exceptions.py`.
 *
 * Hierarchy (matches the Python source exactly):
 *
 *   PyiCloudException                                  (root, extends Error)
 *   ├── PyiCloudAPIResponseException                   (API errors)
 *   │   └── PyiCloudServiceNotActivatedException
 *   ├── PyiCloudFailedLoginException                   (SIBLING of API exc, NOT a child)
 *   ├── PyiCloud2SARequiredException
 *   ├── PyiCloudNoStoredPasswordAvailableException
 *   ├── PyiCloudKeychainUnavailableException           (jsicloud-only: OS keychain unusable)
 *   ├── PyiCloudNoDevicesException
 *   └── PyiCloudSessionDecryptionException             (jsicloud-only: encrypted session unreadable)
 *       └── PyiCloudSessionKeyMissingException         (jsicloud-only: its key is not in the keychain)
 *
 * Every subclass sets `this.name` and calls `Object.setPrototypeOf(this, X.prototype)`
 * so that `instanceof` works correctly across the prototype chain even when the
 * code is transpiled to a CommonJS target that down-levels `extends Error`
 * (the well-known TypeScript "extending built-ins" caveat).
 */

/** Generic iCloud exception (root of the hierarchy). */
export class PyiCloudException extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'PyiCloudException';
    Object.setPrototypeOf(this, PyiCloudException.prototype);
  }
}

/**
 * iCloud response exception.
 *
 * Message formatting mirrors the Python `__init__` exactly:
 *   - start with `reason` (or empty string when falsy),
 *   - append ` (<code>)` when a truthy `code` is provided,
 *   - append `. Retrying ...` when `retry` is true.
 *
 * `reason` and `code` are stored on the instance; `retry` is intentionally
 * NOT stored (it only influences the formatted message), matching the source.
 */
export class PyiCloudAPIResponseException extends PyiCloudException {
  readonly reason: string;
  readonly code?: string | number;

  constructor(reason: string, code?: string | number, retry = false) {
    let message = reason || '';
    if (code) {
      message += ` (${code})`;
    }
    if (retry) {
      message += '. Retrying ...';
    }
    super(message);
    this.name = 'PyiCloudAPIResponseException';
    this.reason = reason;
    this.code = code;
    // retry is NOT stored (matches pyicloud).
    Object.setPrototypeOf(this, PyiCloudAPIResponseException.prototype);
  }
}

/** iCloud service not activated exception (child of the API response exception). */
export class PyiCloudServiceNotActivatedException extends PyiCloudAPIResponseException {
  constructor(reason: string, code?: string | number, retry = false) {
    super(reason, code, retry);
    this.name = 'PyiCloudServiceNotActivatedException';
    Object.setPrototypeOf(this, PyiCloudServiceNotActivatedException.prototype);
  }
}

/**
 * iCloud failed login exception.
 *
 * IMPORTANT: this is a DIRECT child of `PyiCloudException` (a sibling of
 * `PyiCloudAPIResponseException`), NOT a child of the API exception. This
 * preserves the catch-specificity contract: catching `PyiCloudFailedLoginException`
 * must not catch generic API response errors and vice versa.
 */
export class PyiCloudFailedLoginException extends PyiCloudException {
  /**
   * The underlying API error from Apple, when the login failure wraps one. The
   * reference (`pyicloud`) chains this as the exception cause; preserving it
   * lets the CLI surface Apple's *actual* reason/code instead of a generic
   * "bad password" — important when a correct password is rejected for a
   * different reason (throttling, account state, app/2FA quirks, …).
   */
  readonly apiError?: PyiCloudAPIResponseException;

  constructor(message?: string, apiError?: PyiCloudAPIResponseException) {
    const detail = apiError ? apiError.reason || apiError.message || '' : '';
    const code = apiError?.code;
    let msg = message ?? '';
    if (detail) {
      msg += ` — Apple responded: ${detail}${code ? ` (${code})` : ''}`;
    }
    super(msg);
    this.name = 'PyiCloudFailedLoginException';
    this.apiError = apiError;
    Object.setPrototypeOf(this, PyiCloudFailedLoginException.prototype);
  }
}

/** iCloud 2SA (two-step authentication) required exception. */
export class PyiCloud2SARequiredException extends PyiCloudException {
  constructor(appleId: string) {
    super(`Two-step authentication required for account: ${appleId}`);
    this.name = 'PyiCloud2SARequiredException';
    Object.setPrototypeOf(this, PyiCloud2SARequiredException.prototype);
  }
}

/** iCloud no stored password (in keyring) exception. */
export class PyiCloudNoStoredPasswordAvailableException extends PyiCloudException {
  constructor(message?: string) {
    super(message);
    this.name = 'PyiCloudNoStoredPasswordAvailableException';
    Object.setPrototypeOf(this, PyiCloudNoStoredPasswordAvailableException.prototype);
  }
}

/**
 * The OS keychain cannot be used: the native `@napi-rs/keyring` module failed
 * to load (no prebuilt binary for the platform, or its optional platform
 * package was not installed), or it loaded but the secret store rejected the
 * call (e.g. no Secret Service on a headless Linux box). Distinct from
 * {@link PyiCloudNoStoredPasswordAvailableException}: the keychain is not
 * merely empty, it is unreachable, so callers that can do without it (e.g.
 * prompt for the password instead) should fall back. `cause` holds the
 * underlying error.
 */
export class PyiCloudKeychainUnavailableException extends PyiCloudException {
  /** The underlying `require("@napi-rs/keyring")` or keychain call error. */
  readonly cause?: unknown;

  constructor(message?: string, options?: { cause?: unknown }) {
    super(message);
    if (options && 'cause' in options) {
      this.cause = options.cause;
    }
    this.name = 'PyiCloudKeychainUnavailableException';
    Object.setPrototypeOf(this, PyiCloudKeychainUnavailableException.prototype);
  }
}

/** iCloud no devices exception (webservice specific). */
export class PyiCloudNoDevicesException extends PyiCloudException {
  constructor(message?: string) {
    super(message);
    this.name = 'PyiCloudNoDevicesException';
    Object.setPrototypeOf(this, PyiCloudNoDevicesException.prototype);
  }
}

/**
 * Raised when an encrypted session/cookie file cannot be decrypted.
 *
 * The default message guides the user toward recovery because the failure is
 * almost always operational (a wrong/rotated key or a truncated file) rather
 * than a bug: either supply the matching key via `--encryption-key-file` or
 * delete the file so the next login re-creates it from scratch.
 */
export class PyiCloudSessionDecryptionException extends PyiCloudException {
  constructor(
    message = 'Failed to decrypt the session file (wrong key or corrupted file). ' +
      'Pass the correct key with --encryption-key-file, or delete the file to start fresh.',
  ) {
    super(message);
    this.name = 'PyiCloudSessionDecryptionException';
    Object.setPrototypeOf(this, PyiCloudSessionDecryptionException.prototype);
  }
}

/**
 * The persisted session (`.session` / `.cookies.json`) is encrypted, but the
 * OS keychain holds no session-encryption key for the account, so it cannot be
 * read. Raised BEFORE a new key is generated, so the keychain is left as it
 * was and the files are neither overwritten nor deleted.
 *
 * This happens, for example, after upgrading jsicloud 2.x to 3.x on Linux
 * (3.x cannot see the keychain entries 2.x saved, see the CHANGELOG) or when
 * the key was deleted from the keychain. Recover by passing the original key
 * with `encryptionKeyFile` / `--encryption-key-file`, or by deleting
 * {@link files} and signing in again.
 */
export class PyiCloudSessionKeyMissingException extends PyiCloudSessionDecryptionException {
  /** Absolute paths of the encrypted session files that cannot be read. */
  readonly files: string[];

  constructor(accountName: string, files: string[]) {
    super(
      `The saved session for ${accountName} is encrypted, but the OS keychain ` +
        'has no session-encryption key for it, so it cannot be read ' +
        `(${files.join(', ')}). This happens, for example, after upgrading to ` +
        'jsicloud 3 on Linux (which cannot see keychain entries saved by 2.x) ' +
        'or when the key was deleted from the keychain. ' +
        'Either pass the original key (`encryptionKeyFile` / ' +
        '`--encryption-key-file <path>`), or delete those files and sign in ' +
        'again (two-factor authentication will be required).',
    );
    this.files = files;
    this.name = 'PyiCloudSessionKeyMissingException';
    Object.setPrototypeOf(this, PyiCloudSessionKeyMissingException.prototype);
  }
}
