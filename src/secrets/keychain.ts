/**
 * Lazy access to the OS keychain through `@napi-rs/keyring`.
 *
 * The keychain is only needed when it is actually used: resolving a password
 * that was not passed in, or the session-encryption key when no
 * `encryptionKeyFile` is given. The native binding is therefore loaded on
 * first use, so `require('jsicloud')` works even where it cannot load (no
 * prebuilt binary for the platform, or the optional platform package was not
 * installed, e.g. `npm install --omit=optional`).
 *
 * Even a binding that loads can be unusable: on headless Linux there is often
 * no Secret Service on D-Bus, so opening an entry fails (e.g. "The name
 * org.freedesktop.secrets was not provided by any .service files"). Both
 * cases surface as {@link PyiCloudKeychainUnavailableException}, so callers
 * handle "no keychain" in one place.
 *
 * Storage layout per platform (kept compatible with jsicloud 2.x, which used
 * keytar, wherever the library allows it):
 *  - macOS: a generic password with service = `service`, account = `account`
 *    (same item keytar wrote). No target: on macOS a target selects a keychain.
 *  - Windows: a generic credential whose target name is `service/account`,
 *    which is keytar's layout (the library default would be `account.service`).
 *    The credential blob holds the raw UTF-8 bytes of the password, as keytar
 *    wrote it (keytar_win.cc: `CredentialBlob = password.data()`). The
 *    library's getPassword/setPassword use UTF-16 LE on Windows instead, so a
 *    2.x entry would read back as garbage or fail with `BadEncoding`. On
 *    Windows we therefore use getSecret/setSecret and do the UTF-8 encoding
 *    ourselves. (Derived from both libraries' source; not run on Windows.)
 *  - Linux: a Secret Service item searched by {service, username}. keytar used
 *    {service, account}, so 2.x items are NOT visible here. The store is pinned
 *    to `secret-service`: without the pin the library silently falls back to
 *    the kernel keyutils store, which is in-memory and lost on reboot.
 */
import { PyiCloudKeychainUnavailableException } from '../exceptions/icloud.exceptions';

/** The keychain operations jsicloud uses. */
export interface Keychain {
  /** Resolves the stored secret, or `null` when there is no entry. */
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  /** Resolves `false` when there was no entry to delete. */
  deletePassword(service: string, account: string): Promise<boolean>;
}

type Keyring = typeof import('@napi-rs/keyring');
type AsyncEntry = import('@napi-rs/keyring').AsyncEntry;

/** Entry options used on Linux: never fall back to the volatile keyutils store. */
export const LINUX_ENTRY_OPTIONS = { linux: { store: 'secret-service' } } as const;

/** The Windows credential target name: keytar's `service/account` layout. */
export function windowsTarget(service: string, account: string): string {
  return `${service}/${account}`;
}

/**
 * keyring error codes that mean the caller passed a bad argument (empty or
 * over-long attribute), not that the keychain is unreachable. They propagate
 * unchanged, as programmer errors.
 */
const ARGUMENT_ERROR_CODES = new Set(['Invalid', 'TooLong']);

/** How to do without the keychain; names both the library option and the CLI flag. */
const WORKAROUND =
  'To avoid the keychain, pass the password explicitly (`password` / ' +
  '`--password`) and either a session-encryption key file (`encryptionKeyFile` / ' +
  '`--encryption-key-file <path>`) or no encryption (`encrypt: false` / ' +
  '`--no-encrypt`).';

/** First line of an error's message: drops Node's multi-line `Require stack:` and its absolute paths. */
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n')[0].trim();
}

function loadFailure(cause: unknown): PyiCloudKeychainUnavailableException {
  return new PyiCloudKeychainUnavailableException(
    'The OS keychain is unavailable: the native "@napi-rs/keyring" module could ' +
      `not be loaded (${firstLine(cause)}). ${WORKAROUND} To use the keychain, ` +
      'install jsicloud on a platform that @napi-rs/keyring ships a prebuilt ' +
      'binary for, without omitting optional dependencies (the binary comes in ' +
      'a platform package such as @napi-rs/keyring-linux-x64-gnu).',
    { cause },
  );
}

function backendFailure(cause: unknown): PyiCloudKeychainUnavailableException {
  return new PyiCloudKeychainUnavailableException(
    `The OS keychain is unavailable: the secret store refused the request (${firstLine(cause)}). ` +
      `${WORKAROUND} On Linux the keychain needs a running Secret Service ` +
      '(e.g. gnome-keyring or KWallet) on a D-Bus session bus.',
    { cause },
  );
}

function isArgumentError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ARGUMENT_ERROR_CODES.has(code);
}

/** Open the entry for (service, account) with this platform's layout. */
function openEntry(keyring: Keyring, service: string, account: string): AsyncEntry {
  switch (process.platform) {
    case 'win32':
      return keyring.AsyncEntry.withTarget(windowsTarget(service, account), service, account);
    case 'linux':
      return new keyring.AsyncEntry(service, account, LINUX_ENTRY_OPTIONS);
    default:
      return new keyring.AsyncEntry(service, account);
  }
}

/**
 * Read the password of an opened entry. On Windows the blob is read as bytes
 * and decoded as UTF-8 (keytar's format); elsewhere the library's string API
 * already matches what keytar stored.
 */
async function readPassword(entry: AsyncEntry): Promise<string | null> {
  if (process.platform !== 'win32') return entry.getPassword();
  const bytes = await entry.getSecret();
  return bytes ? Buffer.from(bytes).toString('utf8') : null;
}

/** Write the password of an opened entry; on Windows as UTF-8 bytes (see {@link readPassword}). */
function writePassword(entry: AsyncEntry, password: string): Promise<void> {
  if (process.platform !== 'win32') return entry.setPassword(password);
  return entry.setSecret(Buffer.from(password, 'utf8'));
}

/**
 * Wrap the binding so a failure to reach the secret store becomes
 * {@link PyiCloudKeychainUnavailableException}.
 *
 * Classification: the library resolves `null` (get) / `false` (delete) when
 * there is no entry, so "not found" never fails. Opening an entry throws, and
 * calls reject, only when the platform backend fails (Secret Service missing
 * or locked, D-Bus down, Keychain/Credential Manager access denied), which all
 * mean the keychain cannot be used right now. Argument errors (`Invalid`,
 * `TooLong`) are programmer errors and propagate unchanged.
 */
function wrap(keyring: Keyring): Keychain {
  const guard = async <T>(
    service: string,
    account: string,
    call: (entry: AsyncEntry) => Promise<T>,
  ): Promise<T> => {
    try {
      return await call(openEntry(keyring, service, account));
    } catch (err) {
      if (isArgumentError(err)) throw err;
      throw backendFailure(err);
    }
  };
  return {
    getPassword: (service, account) => guard(service, account, readPassword),
    setPassword: (service, account, password) =>
      guard(service, account, (e) => writePassword(e, password)),
    deletePassword: (service, account) => guard(service, account, (e) => e.deletePassword()),
  };
}

let cached: Keychain | undefined;
let loadError: unknown;
let loadFailed = false;

/**
 * Load `@napi-rs/keyring` on first use and cache the outcome. A failed load is
 * cached too: the missing binary will not appear mid-process, so later
 * keychain calls fail fast instead of retrying `require`. Each call throws a
 * fresh exception (same message, `cause` = the original `require` error) so
 * callers never share, and cannot mutate, one error object.
 *
 * @throws PyiCloudKeychainUnavailableException when the native module cannot
 *         be loaded. Calls on the returned keychain reject with it when the
 *         secret store itself is unreachable.
 */
export function loadKeychain(): Keychain {
  if (cached) return cached;
  if (loadFailed) throw loadFailure(loadError);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = wrap(require('@napi-rs/keyring') as Keyring);
  } catch (err) {
    loadFailed = true;
    loadError = err;
    throw loadFailure(err);
  }
  return cached;
}
