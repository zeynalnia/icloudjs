/**
 * Lazy loader for `keytar`, the native OS-keychain binding.
 *
 * keytar is only needed when the OS keychain is actually used: resolving a
 * password that was not passed in, or the session-encryption key when no
 * `encryptionKeyFile` is given. Importing it at module load made every
 * consumer depend on its native binary, so a missing `keytar.node` crashed
 * `require('jsicloud')` even for callers that never touch the keychain. That
 * happens when the binary was never built (npm >= 12 blocks dependency
 * install scripts unless the project approves them) or when the platform
 * secret store library (libsecret on Linux) is absent.
 *
 * Even a keytar that loads can be unusable: on headless Linux there is often
 * no Secret Service on D-Bus, so every call rejects (e.g. "The name
 * org.freedesktop.secrets was not provided by any .service files"). Both
 * cases surface as {@link PyiCloudKeychainUnavailableException}, so callers
 * handle "no keychain" in one place.
 */
import { PyiCloudKeychainUnavailableException } from '../exceptions/icloud.exceptions';

/** The keychain operations jsicloud uses (a subset of keytar's API). */
export interface Keychain {
  /** Resolves the stored secret, or `null` when there is no entry. */
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  /** Resolves `false` when there was no entry to delete. */
  deletePassword(service: string, account: string): Promise<boolean>;
}

type Keytar = typeof import('keytar');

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
    'The OS keychain is unavailable: the native "keytar" module could not be ' +
      `loaded (${firstLine(cause)}). ${WORKAROUND} To use the keychain, install ` +
      'keytar with its install script allowed (npm >= 12: ' +
      '`npm install-scripts approve keytar`, then reinstall); on Linux it also ' +
      'needs libsecret.',
    { cause },
  );
}

function backendFailure(cause: unknown): PyiCloudKeychainUnavailableException {
  return new PyiCloudKeychainUnavailableException(
    `The OS keychain is unavailable: the secret store refused the request (${firstLine(cause)}). ` +
      `${WORKAROUND} On Linux the keychain needs a running Secret Service ` +
      '(e.g. gnome-keyring) on a D-Bus session bus.',
    { cause },
  );
}

/**
 * Wrap keytar so a rejected call becomes {@link PyiCloudKeychainUnavailableException}.
 *
 * Classification: keytar resolves `null` (get) / `false` (delete) when there
 * is no entry, so "not found" never rejects. Its promises reject only when the
 * platform backend fails (Secret Service missing or locked, D-Bus down,
 * Keychain/Credential Manager access denied), which all mean the keychain
 * cannot be used right now. Argument checks ("Account is required.") throw
 * synchronously in keytar's JS layer before any promise exists; those are
 * programmer errors and propagate unchanged.
 */
function wrap(keytar: Keytar): Keychain {
  const guard = <T>(call: () => Promise<T>): Promise<T> => {
    const pending = call(); // a synchronous throw propagates as-is
    return pending.catch((err: unknown) => {
      throw backendFailure(err);
    });
  };
  return {
    getPassword: (service, account) => guard(() => keytar.getPassword(service, account)),
    setPassword: (service, account, password) =>
      guard(() => keytar.setPassword(service, account, password)),
    deletePassword: (service, account) => guard(() => keytar.deletePassword(service, account)),
  };
}

let cached: Keychain | undefined;
let loadError: unknown;
let loadFailed = false;

/**
 * Load `keytar` on first use and cache the outcome. A failed load is cached
 * too: the missing binary will not appear mid-process, so later keychain calls
 * fail fast instead of retrying `require`. Each call throws a fresh exception
 * (same message, `cause` = the original `require` error) so callers never
 * share, and cannot mutate, one error object.
 *
 * @throws PyiCloudKeychainUnavailableException when the native module cannot
 *         be loaded. Calls on the returned keychain reject with it when the
 *         secret store itself is unreachable.
 */
export function loadKeytar(): Keychain {
  if (cached) return cached;
  if (loadFailed) throw loadFailure(loadError);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = wrap(require('keytar') as Keytar);
  } catch (err) {
    loadFailed = true;
    loadError = err;
    throw loadFailure(err);
  }
  return cached;
}
