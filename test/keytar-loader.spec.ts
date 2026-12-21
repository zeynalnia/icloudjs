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
