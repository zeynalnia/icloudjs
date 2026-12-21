/**
 * Secrets / credential storage — TypeScript port of `pyicloud/utils.py`.
 *
 * Thin, stateless wrapper around the OS keychain (`@napi-rs/keyring`, see
 * `./keychain`) plus the interactive password prompt. All keychain calls use `service = KEYRING_SERVICE`
 * (`'pyicloud://icloud-password'`) and `account = username`, so credentials
 * stored by the Python pyicloud library are readable here and vice versa.
 *
 * Never logs the password.
 */
import { Injectable } from '@nestjs/common';
import * as readline from 'readline/promises';
import { Writable } from 'stream';

import { KEYRING_SERVICE } from '../constants';
import { loadKeychain } from './keychain';
import {
  PyiCloudKeychainUnavailableException,
  PyiCloudNoStoredPasswordAvailableException,
} from '../exceptions/icloud.exceptions';

/**
 * Re-export of the casing helper so it is reachable from the secrets module's
 * public surface (the Python `utils` module co-located it with the keyring
 * helpers). Canonical implementation lives in `../util/camelcase`.
 */
export { underscoreToCamelcase } from '../util/camelcase';

@Injectable()
export class SecretsService {
  /**
   * Resolve a password for `username`: keyring first, falling back to an
   * interactive prompt.
   *
   * FIX #5: `interactive` defaults to `process.stdout.isTTY` evaluated at CALL
   * TIME (a default-parameter expression), not once at import (the Python bug
   * captured `sys.stdout.isatty()` at import time).
   *
   * When the keychain itself is unavailable (the keyring binding failed to load, or the
   * secret store rejected the call) an interactive call prompts instead, just
   * as for an empty keychain.
   *
   * @param username    The Apple ID.
   * @param interactive Whether prompting is allowed. Defaults to the current
   *                    TTY state, evaluated on each call.
   * @returns The resolved password.
   *
   * @throws PyiCloudNoStoredPasswordAvailableException when no stored password
   *         exists and the session is non-interactive.
   * @throws PyiCloudKeychainUnavailableException when the keychain is
   *         unavailable and the session is non-interactive.
   */
  async getPassword(
    username: string,
    interactive: boolean = !!process.stdout.isTTY,
  ): Promise<string> {
    try {
      return await this.getPasswordFromKeyring(username);
    } catch (err) {
      if (
        err instanceof PyiCloudNoStoredPasswordAvailableException ||
        err instanceof PyiCloudKeychainUnavailableException
      ) {
        if (!interactive) {
          throw err;
        }
        return this.promptForPassword(username);
      }
      throw err;
    }
  }

  /** Return true when a stored password exists in the keyring for `username`. */
  async passwordExistsInKeyring(username: string): Promise<boolean> {
    try {
      await this.getPasswordFromKeyring(username);
    } catch (err) {
      if (err instanceof PyiCloudNoStoredPasswordAvailableException) {
        return false;
      }
      throw err;
    }
    return true;
  }

  /**
   * Read the stored password from the keyring.
   *
   * @throws PyiCloudNoStoredPasswordAvailableException when the keychain resolves
   *         `null` (no entry).
   * @throws PyiCloudKeychainUnavailableException when the keychain is
   *         unavailable.
   */
  async getPasswordFromKeyring(username: string): Promise<string> {
    const result = await loadKeychain().getPassword(KEYRING_SERVICE, username);
    if (result === null || result === undefined) {
      throw new PyiCloudNoStoredPasswordAvailableException(
        `No pyicloud password for ${username} could be found in the system ` +
          'keychain. Use the `--store-in-keyring` command-line option for ' +
          'storing a password for this username.',
      );
    }
    return result;
  }

  /** Store (or overwrite) the password for `username` in the keyring. */
  async storePasswordInKeyring(username: string, password: string): Promise<void> {
    await loadKeychain().setPassword(KEYRING_SERVICE, username, password);
  }

  /** Delete the stored password for `username` from the keyring. */
  async deletePasswordInKeyring(username: string): Promise<void> {
    await loadKeychain().deletePassword(KEYRING_SERVICE, username);
  }

  /**
   * Prompt the user for a password on the controlling terminal. Split out so it
   * can be overridden/spied in tests. The entered value is returned verbatim
   * and never logged.
   *
   * Security: the typed password is **masked** — it is never echoed to the
   * screen. The prompt text is written while the output is unmuted, then the
   * output is muted so `readline`'s character echo (active in terminal mode) is
   * swallowed. Because `readline` takes over raw mode on a TTY, the OS terminal
   * does not echo either, so nothing the user types appears.
   *
   * `input`/`output` are injectable so the masking can be unit-tested without a
   * real terminal; they default to the process streams.
   */
  protected async promptForPassword(
    username: string,
    input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): Promise<string> {
    const promptText = `Enter iCloud password for ${username}: `;
    const isTty = Boolean(input.isTTY);

    // Proxy to `output` but drop writes while muted, so keystrokes never echo.
    const masked = new Writable({
      write(
        chunk: unknown,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ): void {
        if (!masked.muted) {
          output.write(chunk as string | Uint8Array);
        }
        callback();
      },
    }) as Writable & { muted: boolean };
    masked.muted = false;

    const rl = readline.createInterface({
      input,
      output: masked,
      terminal: isTty,
    });

    try {
      output.write(promptText); // visible prompt (unmuted)
      masked.muted = true; // suppress echo of the typed characters
      const answer = await rl.question('');
      output.write('\n'); // the Enter newline was muted — emit it so the cursor moves on
      return answer;
    } finally {
      masked.muted = false;
      rl.close();
    }
  }
}
