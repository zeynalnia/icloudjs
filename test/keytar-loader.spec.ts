/* eslint-disable @typescript-eslint/no-require-imports -- jest.isolateModules needs a synchronous require() */
/**
 * keytar-loader.spec.ts — `src/secrets/keytar-loader.ts`.
 *
 * keytar is loaded lazily: importing jsicloud must not require the native
 * binding, and a missing binding must surface as a clear PyiCloudException
 * only when the keychain is actually used.
 */
import { PyiCloudException } from '../src/exceptions/icloud.exceptions';

/** Simulate a keytar whose native binary is missing (npm >= 12 blocked its install script). */
function mockBrokenKeytar(): void {
  jest.doMock('keytar', () => {
    throw new Error("Cannot find module '../build/Release/keytar.node'");
  });
}

afterEach(() => {
  jest.resetModules();
  jest.dontMock('keytar');
});

describe('lazy keytar loading', () => {
  it('imports the package without loading keytar', () => {
    mockBrokenKeytar();
    jest.isolateModules(() => {
      expect(() => require('../src')).not.toThrow();
    });
  });

  it('fails keychain use with a clear PyiCloudException when keytar cannot load', async () => {
    mockBrokenKeytar();
    let SecretsService!: typeof import('../src/secrets/secrets.service').SecretsService;
    let SessionKeyService!: typeof import('../src/secrets/session-key.service').SessionKeyService;
    let PyiCloudExceptionIsolated!: typeof PyiCloudException;
    jest.isolateModules(() => {
      ({ SecretsService } = require('../src/secrets/secrets.service'));
      ({ SessionKeyService } = require('../src/secrets/session-key.service'));
      ({
        PyiCloudException: PyiCloudExceptionIsolated,
      } = require('../src/exceptions/icloud.exceptions'));
    });

    const err = await new SecretsService()
      .passwordExistsInKeyring('user@example.com')
      .catch((e) => e);
    expect(err).toBeInstanceOf(PyiCloudExceptionIsolated);
    expect((err as Error).message).toContain('The OS keychain is unavailable');
    expect((err as Error).message).toContain("Cannot find module '../build/Release/keytar.node'");
    expect((err as Error).message).toContain('npm install-scripts approve keytar');

    await expect(new SessionKeyService().getKeyFromKeychain('user@example.com')).rejects.toThrow(
      /The OS keychain is unavailable/,
    );
  });

  it('does not touch keytar when a key file is used', async () => {
    mockBrokenKeytar();
    const fs = await import('fs/promises');
    const os = await import('os');
    const path = await import('path');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsicloud-keyfile-'));
    const keyFile = path.join(dir, 'session.key');
    await fs.writeFile(keyFile, Buffer.alloc(32, 3).toString('base64'));
    try {
      let SessionKeyService!: typeof import('../src/secrets/session-key.service').SessionKeyService;
      jest.isolateModules(() => {
        ({ SessionKeyService } = require('../src/secrets/session-key.service'));
      });
      const key = await new SessionKeyService().resolveKey({
        accountName: 'user@example.com',
        encrypt: true,
        encryptionKeyFile: keyFile,
      });
      expect(key?.length).toBe(32);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('caches a failed load instead of retrying require on every keychain call', () => {
    // A throwing jest.doMock factory is re-run on each require (a failed module
    // is not registered), so the factory count really measures loadKeytar's cache.
    const factory = jest.fn(() => {
      throw new Error('keytar.node missing');
    });
    jest.doMock('keytar', factory);
    jest.isolateModules(() => {
      const { loadKeytar } = require('../src/secrets/keytar-loader');
      const {
        PyiCloudKeychainUnavailableException: Unavailable,
      } = require('../src/exceptions/icloud.exceptions');
      expect(() => loadKeytar()).toThrow(Unavailable);
      expect(() => loadKeytar()).toThrow(Unavailable);
    });
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe('SecretsService.getPassword with an unavailable keychain', () => {
  function isolatedSecrets() {
    mockBrokenKeytar();
    let SecretsService!: typeof import('../src/secrets/secrets.service').SecretsService;
    let Unavailable!: typeof import('../src/exceptions/icloud.exceptions').PyiCloudKeychainUnavailableException;
    jest.isolateModules(() => {
      ({ SecretsService } = require('../src/secrets/secrets.service'));
      ({
        PyiCloudKeychainUnavailableException: Unavailable,
      } = require('../src/exceptions/icloud.exceptions'));
    });
    return { SecretsService, Unavailable };
  }

  it('prompts for the password when interactive', async () => {
    const { SecretsService } = isolatedSecrets();
    const secrets = new SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');

    await expect(secrets.getPassword('user@example.com', true)).resolves.toBe('typed-pw');
    expect(prompt).toHaveBeenCalledWith('user@example.com');
  });

  it('throws PyiCloudKeychainUnavailableException when non-interactive', async () => {
    const { SecretsService, Unavailable } = isolatedSecrets();
    const err = await new SecretsService().getPassword('user@example.com', false).catch((e) => e);
    expect(err).toBeInstanceOf(Unavailable);
  });
});

describe('keychain-unavailable error', () => {
  it('names the option and the flag, keeps only the first line, and sets cause', () => {
    const original = new Error(
      "Cannot find module '../build/Release/keytar.node'\nRequire stack:\n- /home/someone/app/node_modules/keytar/lib/keytar.js",
    );
    jest.doMock('keytar', () => {
      throw original;
    });
    jest.isolateModules(() => {
      const { loadKeytar } = require('../src/secrets/keytar-loader');
      let err: Error & { cause?: unknown } = new Error('not thrown');
      try {
        loadKeytar();
      } catch (e) {
        err = e as Error;
      }
      expect(err.message).toContain("Cannot find module '../build/Release/keytar.node'");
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
  });

  it('throws a fresh exception per call after a failed load, with the same message and cause', () => {
    const original = new Error('keytar.node missing');
    jest.doMock('keytar', () => {
      throw original;
    });
    jest.isolateModules(() => {
      const { loadKeytar } = require('../src/secrets/keytar-loader');
      const catchIt = (): Error & { cause?: unknown } => {
        try {
          loadKeytar();
        } catch (e) {
          return e as Error;
        }
        throw new Error('loadKeytar did not throw');
      };
      const first = catchIt();
      const second = catchIt();
      expect(second).not.toBe(first);
      expect(second.message).toBe(first.message);
      expect(first.cause).toBe(original);
      expect(second.cause).toBe(original);
    });
  });
});

/**
 * Simulate headless Linux: keytar loads, but every call rejects because no
 * Secret Service is running on D-Bus.
 */
const NO_SECRET_SERVICE = 'The name org.freedesktop.secrets was not provided by any .service files';
function mockRejectingKeytar(): Record<
  'getPassword' | 'setPassword' | 'deletePassword',
  jest.Mock
> {
  const backend = {
    getPassword: jest.fn(() => Promise.reject(new Error(NO_SECRET_SERVICE))),
    setPassword: jest.fn(() => Promise.reject(new Error(NO_SECRET_SERVICE))),
    deletePassword: jest.fn(() => Promise.reject(new Error(NO_SECRET_SERVICE))),
  };
  jest.doMock('keytar', () => backend);
  return backend;
}

function isolatedServices() {
  let SecretsService!: typeof import('../src/secrets/secrets.service').SecretsService;
  let SessionKeyService!: typeof import('../src/secrets/session-key.service').SessionKeyService;
  let exc!: typeof import('../src/exceptions/icloud.exceptions');
  jest.isolateModules(() => {
    ({ SecretsService } = require('../src/secrets/secrets.service'));
    ({ SessionKeyService } = require('../src/secrets/session-key.service'));
    exc = require('../src/exceptions/icloud.exceptions');
  });
  return { SecretsService, SessionKeyService, exc };
}

describe('keytar loads but the secret store rejects every call', () => {
  it('maps getPassword/setPassword/deletePassword rejections to PyiCloudKeychainUnavailableException with cause', async () => {
    mockRejectingKeytar();
    const { SecretsService, exc } = isolatedServices();
    const secrets = new SecretsService();

    for (const call of [
      () => secrets.getPasswordFromKeyring('u@x.com'),
      () => secrets.passwordExistsInKeyring('u@x.com'),
      () => secrets.storePasswordInKeyring('u@x.com', 'pw'),
      () => secrets.deletePasswordInKeyring('u@x.com'),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
      expect((err as Error).message).toContain(NO_SECRET_SERVICE);
      expect((err as Error).message).toContain('`--encryption-key-file <path>`');
      expect(((err as { cause?: Error }).cause as Error).message).toBe(NO_SECRET_SERVICE);
    }
  });

  it('routes SessionKeyService through the same wrapper', async () => {
    mockRejectingKeytar();
    const { SessionKeyService, exc } = isolatedServices();
    const keys = new SessionKeyService();

    await expect(keys.keyExistsInKeychain('u@x.com')).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
    await expect(keys.resolveKey({ accountName: 'u@x.com', encrypt: true })).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
    await expect(keys.storeKeyInKeychain('u@x.com', Buffer.alloc(32))).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
  });

  it('prompts for the password when interactive, and throws when not', async () => {
    mockRejectingKeytar();
    const { SecretsService, exc } = isolatedServices();
    const secrets = new SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');

    await expect(secrets.getPassword('u@x.com', true)).resolves.toBe('typed-pw');
    expect(prompt).toHaveBeenCalledWith('u@x.com');
    await expect(secrets.getPassword('u@x.com', false)).rejects.toBeInstanceOf(
      exc.PyiCloudKeychainUnavailableException,
    );
  });

  it('still reports a resolved null as PyiCloudNoStoredPasswordAvailableException', async () => {
    const backend = mockRejectingKeytar();
    backend.getPassword.mockResolvedValue(null);
    backend.deletePassword.mockResolvedValue(false);
    const { SecretsService, SessionKeyService, exc } = isolatedServices();
    const secrets = new SecretsService();

    const err = await secrets.getPasswordFromKeyring('u@x.com').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(exc.PyiCloudNoStoredPasswordAvailableException);
    expect(err).not.toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
    await expect(secrets.passwordExistsInKeyring('u@x.com')).resolves.toBe(false);
    await expect(secrets.deletePasswordInKeyring('u@x.com')).resolves.toBeUndefined();
    await expect(new SessionKeyService().keyExistsInKeychain('u@x.com')).resolves.toBe(false);
  });

  it('lets a synchronous argument error from keytar propagate unchanged', async () => {
    const backend = mockRejectingKeytar();
    const argError = new Error('Account is required.');
    backend.getPassword.mockImplementation(() => {
      throw argError;
    });
    const { SecretsService, exc } = isolatedServices();

    const err = await new SecretsService().getPasswordFromKeyring('').catch((e: unknown) => e);
    expect(err).toBe(argError);
    expect(err).not.toBeInstanceOf(exc.PyiCloudKeychainUnavailableException);
  });
});
