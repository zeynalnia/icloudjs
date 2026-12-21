/* eslint-disable @typescript-eslint/no-require-imports -- jest.isolateModules needs a synchronous require() */
/**
 * keychain.spec.ts — `src/secrets/keychain.ts`, the lazy wrapper around
 * `@napi-rs/keyring`.
 *
 * Importing jsicloud must not load the native binding; a binding that cannot
 * load, or a secret store that cannot be reached, must surface as
 * PyiCloudKeychainUnavailableException only when the keychain is used; and
 * each platform must address its entries the way jsicloud 2.x (keytar) did,
 * where the binding allows it.
 */
import { KEYRING_SERVICE, SESSION_KEY_KEYRING_SERVICE } from '../src/constants';
import {
  EntryBackend,
  memoryBackend,
  mockKeyring,
  mockUnloadableKeyring,
  NO_SECRET_SERVICE,
  rejectingBackend,
  withPlatform,
} from './helpers/mock-keyring';

const USER = 'user@example.com';

afterEach(() => {
  jest.resetModules();
  jest.dontMock('@napi-rs/keyring');
});

function isolated() {
  let SecretsService!: typeof import('../src/secrets/secrets.service').SecretsService;
  let SessionKeyService!: typeof import('../src/secrets/session-key.service').SessionKeyService;
  let keychain!: typeof import('../src/secrets/keychain');
  let exc!: typeof import('../src/exceptions/icloud.exceptions');
  jest.isolateModules(() => {
    ({ SecretsService } = require('../src/secrets/secrets.service'));
    ({ SessionKeyService } = require('../src/secrets/session-key.service'));
    keychain = require('../src/secrets/keychain');
    exc = require('../src/exceptions/icloud.exceptions');
  });
  return { SecretsService, SessionKeyService, keychain, exc };
}

describe('lazy loading', () => {
  it('imports the package without loading @napi-rs/keyring', () => {
    const factory = mockUnloadableKeyring();
    jest.isolateModules(() => {
      expect(() => require('../src')).not.toThrow();
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it('fails keychain use with a clear PyiCloudException when the binding cannot load', async () => {
    mockUnloadableKeyring();
    const { SecretsService, SessionKeyService, exc } = isolated();

    const err = await new SecretsService().passwordExistsInKeyring(USER).catch((e) => e);
    expect(err).toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
    expect(err).toBeInstanceOf(exc.PyiCloudException);
    const message = (err as Error).message;
    expect(message).toContain('The OS keychain is unavailable');
    expect(message).toContain('"@napi-rs/keyring" module could not be loaded');
    expect(message).toContain('Cannot find native binding');
    expect(message).toContain('prebuilt binary');
    expect(message).toContain('optional dependencies');
    // keytar-era advice no longer applies.
    expect(message).not.toContain('install-scripts');
    expect(message).not.toContain('keytar');
    expect(message).not.toContain('libsecret');

    await expect(new SessionKeyService().getKeyFromKeychain(USER)).rejects.toThrow(
      /The OS keychain is unavailable/,
    );
  });

  it('does not load the binding when a key file is used', async () => {
    const factory = mockUnloadableKeyring();
    const fs = await import('fs/promises');
    const os = await import('os');
    const path = await import('path');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsicloud-keyfile-'));
    const keyFile = path.join(dir, 'session.key');
    await fs.writeFile(keyFile, Buffer.alloc(32, 3).toString('base64'));
    try {
      const { SessionKeyService } = isolated();
      const key = await new SessionKeyService().resolveKey({
        accountName: USER,
        encrypt: true,
        encryptionKeyFile: keyFile,
      });
      expect(key?.length).toBe(32);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('caches a failed load instead of retrying require on every keychain call', () => {
    // A throwing jest.doMock factory is re-run on each require (a failed module
    // is not registered), so the factory count really measures the cache.
    const factory = mockUnloadableKeyring(new Error('binding missing'));
    const { keychain, exc } = isolated();
    expect(() => keychain.loadKeychain()).toThrow(exc.PyiCloudKeychainUnavailableException);
    expect(() => keychain.loadKeychain()).toThrow(exc.PyiCloudKeychainUnavailableException);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('names the option and the flag, keeps only the first line, and sets cause', () => {
    const original = new Error(
      'Cannot find native binding.\nRequire stack:\n- /home/someone/app/node_modules/@napi-rs/keyring/index.js',
    );
    mockUnloadableKeyring(original);
    const { keychain } = isolated();
    let err: Error & { cause?: unknown } = new Error('not thrown');
    try {
      keychain.loadKeychain();
    } catch (e) {
      err = e as Error;
    }
    expect(err.message).toContain('Cannot find native binding.');
    expect(err.message).not.toContain('Require stack');
    expect(err.message).not.toContain('/home/someone');
    expect(err.message).not.toContain('\n');
    for (const name of [
      '`password` / `--password`',
      '`encryptionKeyFile` / `--encryption-key-file <path>`',
      '`encrypt: false` / `--no-encrypt`',
    ]) {
      expect(err.message).toContain(name);
    }
    expect(err.cause).toBe(original);
  });

  it('throws a fresh exception per call after a failed load, with the same message and cause', () => {
    const original = new Error('binding missing');
    mockUnloadableKeyring(original);
    const { keychain } = isolated();
    const catchIt = (): Error & { cause?: unknown } => {
      try {
        keychain.loadKeychain();
      } catch (e) {
        return e as Error;
      }
      throw new Error('loadKeychain did not throw');
    };
    const first = catchIt();
    const second = catchIt();
    expect(second).not.toBe(first);
    expect(second.message).toBe(first.message);
    expect(first.cause).toBe(original);
    expect(second.cause).toBe(original);
  });
});

describe('entry layout per platform', () => {
  /** Run every keychain call jsicloud makes, on `platform`. */
  async function exercise(platform: NodeJS.Platform) {
    const backend = memoryBackend();
    const opened = mockKeyring(backend);
    await withPlatform(platform, async () => {
      const { SecretsService, SessionKeyService } = isolated();
      const secrets = new SecretsService();
      await secrets.passwordExistsInKeyring(USER);
      await secrets.storePasswordInKeyring(USER, 'pw');
      await secrets.deletePasswordInKeyring(USER);
      await new SessionKeyService().resolveKey({ accountName: USER, encrypt: true });
    });
    return { opened, backend };
  }

  it('macOS: service + account, no target and no options (same item keytar wrote)', async () => {
    const { opened, backend } = await exercise('darwin');
    expect(opened).toEqual([
      { via: 'constructor', service: KEYRING_SERVICE, account: USER, options: undefined },
      { via: 'constructor', service: KEYRING_SERVICE, account: USER, options: undefined },
      { via: 'constructor', service: KEYRING_SERVICE, account: USER, options: undefined },
      // resolveKey: read (none), then store a fresh key.
      {
        via: 'constructor',
        service: SESSION_KEY_KEYRING_SERVICE,
        account: USER,
        options: undefined,
      },
      {
        via: 'constructor',
        service: SESSION_KEY_KEYRING_SERVICE,
        account: USER,
        options: undefined,
      },
    ]);
    expect(backend.setPassword).toHaveBeenCalledWith('pw');
    expect(backend.deletePassword).toHaveBeenCalledTimes(1);
    expect(backend.getPassword).toHaveBeenCalled();
    expect(backend.getSecret).not.toHaveBeenCalled();
    expect(backend.setSecret).not.toHaveBeenCalled();
  });

  it("Windows: keytar's `service/account` target name", async () => {
    const { opened } = await exercise('win32');
    expect(opened).toHaveLength(5);
    for (const entry of opened) {
      expect(entry.via).toBe('withTarget');
      expect(entry.target).toBe(`${entry.service}/${entry.account}`);
      expect(entry.options).toBeUndefined();
    }
    expect(opened[0]).toEqual({
      via: 'withTarget',
      target: 'pyicloud://icloud-password/user@example.com',
      service: KEYRING_SERVICE,
      account: USER,
      options: undefined,
    });
    expect(opened[3].target).toBe('jsicloud://session-encryption-key/user@example.com');
  });

  it('Linux: pinned to the Secret Service store, never the volatile keyutils fallback', async () => {
    const { opened } = await exercise('linux');
    expect(opened).toHaveLength(5);
    for (const entry of opened) {
      expect(entry).toEqual({
        via: 'constructor',
        service: entry.service,
        account: USER,
        options: { linux: { store: 'secret-service' } },
      });
    }
  });

  it.each(['darwin', 'linux'] as const)(
    '%s: reads and writes through getPassword/setPassword (string API)',
    async (platform) => {
      const { backend } = await exercise(platform);
      expect(backend.getPassword).toHaveBeenCalledTimes(2);
      expect(backend.setPassword).toHaveBeenCalledWith('pw');
      expect(backend.setPassword).toHaveBeenCalledTimes(2);
      expect(backend.getSecret).not.toHaveBeenCalled();
      expect(backend.setSecret).not.toHaveBeenCalled();
    },
  );

  it('windowsTarget joins service and account with a slash', () => {
    const { keychain } = isolated();
    expect(keychain.windowsTarget('svc', 'a@b.c')).toBe('svc/a@b.c');
  });
});

describe('a secret store that cannot be reached', () => {
  /** Every call jsicloud makes, paired with how SecretsService/SessionKeyService run it. */
  function calls(mods: ReturnType<typeof isolated>) {
    const secrets = new mods.SecretsService();
    const keys = new mods.SessionKeyService();
    return [
      () => secrets.getPasswordFromKeyring(USER),
      () => secrets.passwordExistsInKeyring(USER),
      () => secrets.storePasswordInKeyring(USER, 'pw'),
      () => secrets.deletePasswordInKeyring(USER),
      () => keys.keyExistsInKeychain(USER),
      () => keys.storeKeyInKeychain(USER, Buffer.alloc(32)),
      () => keys.resolveKey({ accountName: USER, encrypt: true }),
    ];
  }

  it.each([
    ['opening the entry throws (Linux: no Secret Service on D-Bus)', 'open'],
    ['the call rejects (locked or refused)', 'reject'],
  ])('maps it to PyiCloudKeychainUnavailableException with cause when %s', async (_l, mode) => {
    const openError = Object.assign(new Error(NO_SECRET_SERVICE), { code: 'PlatformFailure' });
    if (mode === 'open') mockKeyring(memoryBackend(), openError);
    else mockKeyring(rejectingBackend());
    const mods = withPlatform('linux', () => isolated());

    for (const call of calls(mods)) {
      const err = await withPlatform('linux', call).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(mods.exc.PyiCloudKeychainUnavailableException);
      expect((err as Error).message).toContain(NO_SECRET_SERVICE);
      expect((err as Error).message).toContain('`--encryption-key-file <path>`');
      expect((err as Error).message).toContain('Secret Service');
      expect(((err as { cause?: Error }).cause as Error).message).toBe(NO_SECRET_SERVICE);
    }
  });

  it('prompts for the password when interactive, and throws when not', async () => {
    mockKeyring(rejectingBackend());
    const { SecretsService, exc } = isolated();
    const secrets = new SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');

    await expect(secrets.getPassword(USER, true)).resolves.toBe('typed-pw');
    expect(prompt).toHaveBeenCalledWith(USER);
    await expect(secrets.getPassword(USER, false)).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
  });

  it('prompts when the binding cannot load, and throws when not interactive', async () => {
    mockUnloadableKeyring();
    const { SecretsService, exc } = isolated();
    const secrets = new SecretsService();
    jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');

    await expect(secrets.getPassword(USER, true)).resolves.toBe('typed-pw');
    await expect(secrets.getPassword(USER, false)).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
  });
});

describe('a working, empty keychain', () => {
  it('reports a resolved null as PyiCloudNoStoredPasswordAvailableException', async () => {
    const backend: EntryBackend = memoryBackend();
    mockKeyring(backend);
    const { SecretsService, SessionKeyService, exc } = isolated();
    const secrets = new SecretsService();

    const err = await secrets.getPasswordFromKeyring(USER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(exc.PyiCloudNoStoredPasswordAvailableException);
    expect(err).not.toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
    await expect(secrets.passwordExistsInKeyring(USER)).resolves.toBe(false);
    await expect(secrets.deletePasswordInKeyring(USER)).resolves.toBeUndefined();
    await expect(new SessionKeyService().keyExistsInKeychain(USER)).resolves.toBe(false);
  });

  it('returns a stored password', async () => {
    const backend = memoryBackend();
    backend.getPassword.mockResolvedValue('stored-pw');
    mockKeyring(backend);
    const { SecretsService } = isolated();
    await expect(new SecretsService().getPasswordFromKeyring(USER)).resolves.toBe('stored-pw');
  });

  it.each(['Invalid', 'TooLong'])('lets a %s argument error propagate unchanged', async (code) => {
    const argError = Object.assign(new Error('Invalid attribute: account is empty'), { code });
    mockKeyring(memoryBackend(), argError);
    const { SecretsService, exc } = isolated();

    const err = await new SecretsService().getPasswordFromKeyring('').catch((e: unknown) => e);
    expect(err).toBe(argError);
    expect(err).not.toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
  });
});

describe("Windows: keytar's UTF-8 credential blob", () => {
  /**
   * A stateful Windows backend: getSecret/setSecret hold the raw credential
   * blob, as Credential Manager does. getPassword/setPassword would decode it
   * as UTF-16 LE, which is wrong for keytar's blobs, so they must not be used.
   */
  function blobBackend(initial: Uint8Array | null = null) {
    let blob: number[] | null = initial ? Array.from(initial) : null;
    const backend = memoryBackend();
    backend.getSecret.mockImplementation(async () => (blob ? [...blob] : null));
    backend.setSecret.mockImplementation(async (bytes: Uint8Array) => {
      blob = Array.from(bytes);
    });
    backend.deletePassword.mockImplementation(async () => {
      const had = blob !== null;
      blob = null;
      return had;
    });
    return { backend, blob: () => blob };
  }

  function expectNoStringApi(backend: EntryBackend) {
    expect(backend.getPassword).not.toHaveBeenCalled();
    expect(backend.setPassword).not.toHaveBeenCalled();
  }

  // 'pässwörd€' is 13 UTF-8 bytes: an odd length, which UTF-16 cannot decode.
  it.each(['pässwörd€', 'abc', 'pw12'])(
    'reads a blob keytar wrote as raw UTF-8 (%j)',
    async (password) => {
      const utf8 = Buffer.from(password, 'utf8');
      const { backend } = blobBackend(utf8);
      mockKeyring(backend);
      await withPlatform('win32', async () => {
        const { SecretsService } = isolated();
        const secrets = new SecretsService();
        await expect(secrets.getPasswordFromKeyring(USER)).resolves.toBe(password);
        await expect(secrets.passwordExistsInKeyring(USER)).resolves.toBe(true);
      });
      expect(backend.getSecret).toHaveBeenCalled();
      expectNoStringApi(backend);
    },
  );

  it.each(['pässwörd€', 'abc'])(
    'writes exactly the UTF-8 bytes and reads them back (%j)',
    async (password) => {
      const { backend, blob } = blobBackend();
      mockKeyring(backend);
      await withPlatform('win32', async () => {
        const { SecretsService } = isolated();
        const secrets = new SecretsService();
        await secrets.storePasswordInKeyring(USER, password);
        expect(blob()).toEqual(Array.from(Buffer.from(password, 'utf8')));
        await expect(secrets.getPasswordFromKeyring(USER)).resolves.toBe(password);
      });
      expect(backend.setSecret).toHaveBeenCalledTimes(1);
      const written = backend.setSecret.mock.calls[0][0] as Uint8Array;
      expect(written).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(written).equals(Buffer.from(password, 'utf8'))).toBe(true);
      expectNoStringApi(backend);
    },
  );

  it('round-trips the session key through the blob', async () => {
    const { backend, blob } = blobBackend();
    mockKeyring(backend);
    await withPlatform('win32', async () => {
      const { SessionKeyService } = isolated();
      const keys = new SessionKeyService();
      await expect(keys.keyExistsInKeychain(USER)).resolves.toBe(false);
      const key = await keys.resolveKey({ accountName: USER, encrypt: true });
      expect(key?.length).toBe(32);
      expect(blob()).not.toBeNull();
      await expect(keys.keyExistsInKeychain(USER)).resolves.toBe(true);
      await expect(keys.resolveKey({ accountName: USER, encrypt: true })).resolves.toEqual(key);
    });
    expectNoStringApi(backend);
  });

  it('treats a null blob as no stored password', async () => {
    const { backend } = blobBackend();
    mockKeyring(backend);
    await withPlatform('win32', async () => {
      const { SecretsService, SessionKeyService, exc } = isolated();
      const secrets = new SecretsService();
      const err = await secrets.getPasswordFromKeyring(USER).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(exc.PyiCloudNoStoredPasswordAvailableException);
      await expect(secrets.passwordExistsInKeyring(USER)).resolves.toBe(false);
      await expect(new SessionKeyService().keyExistsInKeychain(USER)).resolves.toBe(false);
    });
    expect(backend.getSecret).toHaveBeenCalled();
    expectNoStringApi(backend);
  });

  it('maps a rejected getSecret/setSecret to PyiCloudKeychainUnavailableException with cause', async () => {
    const backend = rejectingBackend('Platform failure: access denied');
    mockKeyring(backend);
    await withPlatform('win32', async () => {
      const { SecretsService, exc } = isolated();
      const secrets = new SecretsService();
      for (const call of [
        () => secrets.getPasswordFromKeyring(USER),
        () => secrets.storePasswordInKeyring(USER, 'pw'),
      ]) {
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
        expect((err as Error).message).toContain('access denied');
        expect(((err as { cause?: Error }).cause as Error).message).toBe(
          'Platform failure: access denied',
        );
      }
    });
    expect(backend.getSecret).toHaveBeenCalledTimes(1);
    expect(backend.setSecret).toHaveBeenCalledTimes(1);
    expectNoStringApi(backend);
  });
});
