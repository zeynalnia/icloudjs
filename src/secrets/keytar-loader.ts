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
 */
import { PyiCloudKeychainUnavailableException } from '../exceptions/icloud.exceptions';

export type Keytar = typeof import('keytar');

let cached: Keytar | undefined;
let loadError: PyiCloudKeychainUnavailableException | undefined;

/**
 * Load `keytar` on first use and cache the outcome. A failed load is cached
 * too: the missing binary will not appear mid-process, so later keychain calls
 * fail fast with the same error instead of retrying `require`.
 *
 * @throws PyiCloudKeychainUnavailableException when the native module cannot
 *         be loaded, naming the cause and the ways around it.
 */
export function loadKeytar(): Keytar {
  if (cached) return cached;
  if (loadError) throw loadError;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require('keytar') as Keytar;
  } catch (err) {
    loadError = new PyiCloudKeychainUnavailableException(
      'The OS keychain is unavailable: the native "keytar" module could not be ' +
        `loaded (${(err as Error).message}). Pass the password explicitly and set ` +
        'encryptionKeyFile (or encrypt: false) to avoid the keychain, or install ' +
        'keytar with its install script allowed (npm >= 12: ' +
        '`npm install-scripts approve keytar`, then reinstall). On Linux the ' +
        'keychain also needs libsecret.',
    );
    throw loadError;
  }
  return cached;
}
