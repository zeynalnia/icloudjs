/* eslint-disable @typescript-eslint/no-require-imports -- jest.isolateModules needs a synchronous require() */
/**
 * cli-keychain-unavailable.spec.ts — `runCli` when the OS keychain is unusable.
 *
 * Covers both ways the keychain goes missing:
 *  - `@napi-rs/keyring` fails to load (no prebuilt binary for the platform);
 *  - it loads but opening an entry fails (headless Linux, no Secret Service);
 *  - it loads but every call rejects (locked or refused store).
 *
 * Uses the REAL SecretsService and SessionKeyService over the broken binding,
 * so the CLI sees exactly what an end user sees. The CLI, the services and
 * the exception classes are required from one isolated module registry so
 * `instanceof` checks line up.
 */
import type { CliApi, CliDeps } from '../src/cli/fmip-cli';
import {
  memoryBackend,
  mockKeyring,
  mockUnloadableKeyring,
  NO_SECRET_SERVICE,
  rejectingBackend,
} from './helpers/mock-keyring';

type Isolated = {
  runCli: typeof import('../src/cli/fmip-cli').runCli;
  SecretsService: typeof import('../src/secrets/secrets.service').SecretsService;
  SessionKeyService: typeof import('../src/secrets/session-key.service').SessionKeyService;
  PyiCloudFailedLoginException: typeof import('../src/exceptions/icloud.exceptions').PyiCloudFailedLoginException;
};

const MODES: Array<[string, () => void]> = [
  ['@napi-rs/keyring fails to load', () => void mockUnloadableKeyring()],
  [
    'no Secret Service (opening an entry fails)',
    () =>
      void mockKeyring(
        memoryBackend(),
        Object.assign(new Error(NO_SECRET_SERVICE), { code: 'PlatformFailure' }),
      ),
  ],
  ['the secret store rejects every call', () => void mockKeyring(rejectingBackend())],
];

function load(): Isolated {
  let mods!: Isolated;
  jest.isolateModules(() => {
    mods = {
      runCli: require('../src/cli/fmip-cli').runCli,
      SecretsService: require('../src/secrets/secrets.service').SecretsService,
      SessionKeyService: require('../src/secrets/session-key.service').SessionKeyService,
      PyiCloudFailedLoginException: require('../src/exceptions/icloud.exceptions')
        .PyiCloudFailedLoginException,
    };
  });
  return mods;
}

afterEach(() => {
  jest.resetModules();
  jest.dontMock('@napi-rs/keyring');
});

function makeApi(): CliApi {
  return {
    requires2fa: false,
    requires2sa: false,
    trustedDevices: Promise.resolve([]),
    requestTwoFactorCode: jest.fn(),
    validate2faCode: jest.fn(),
    sendVerificationCode: jest.fn(),
    validateVerificationCode: jest.fn(),
    findMyiPhone: jest.fn().mockResolvedValue({ all: [] }),
  };
}

function makeDeps(
  mods: Isolated,
  opts: {
    interactive: boolean;
    createService?: jest.Mock;
    secrets?: InstanceType<Isolated['SecretsService']>;
  },
) {
  const err: string[] = [];
  const exit = jest.fn((_code: number) => undefined as never);
  const confirm = jest.fn(async () => true);
  const createService = opts.createService ?? jest.fn(async () => makeApi());
  const deps: CliDeps = {
    createService: createService as never,
    secrets: opts.secrets ?? new mods.SecretsService(),
    sessionKey: new mods.SessionKeyService(),
    stdin: jest.fn(async () => ''),
    confirm,
    exit: exit as unknown as (code: number) => never,
    log: () => undefined,
    errlog: (l: string) => err.push(l),
    interactive: opts.interactive,
  };
  return { deps, err, exit, confirm, createService };
}

describe.each(MODES)('runCli — keychain unavailable (%s)', (_mode, breakKeychain) => {
  it('succeeds with --password --no-encrypt -n (the documented workaround)', async () => {
    breakKeychain();
    const mods = load();
    const { deps, exit, err } = makeDeps(mods, { interactive: true });

    await mods.runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt', '-n'], deps);

    expect(err).toEqual([]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('succeeds interactively with --password and does not offer to save', async () => {
    breakKeychain();
    const mods = load();
    const { deps, exit, confirm } = makeDeps(mods, { interactive: true });

    await mods.runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt'], deps);

    expect(confirm).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('prompts for the password interactively when none is given', async () => {
    breakKeychain();
    const mods = load();
    const secrets = new mods.SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');
    const { deps, exit, createService } = makeDeps(mods, { interactive: true, secrets });

    await mods.runCli(['--username', 'u@x.com', '--no-encrypt'], deps);

    expect(prompt).toHaveBeenCalledWith('u@x.com');
    expect(createService).toHaveBeenCalledWith('u@x.com', 'typed-pw', false, false, '');
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('explains the keychain failure before "No password supplied" when non-interactive', async () => {
    breakKeychain();
    const mods = load();
    const { deps, err, exit } = makeDeps(mods, { interactive: false });

    await mods.runCli(['--username', 'u@x.com', '--no-encrypt'], deps);

    expect(err[0]).toContain('The OS keychain is unavailable');
    expect(err).toContain('No password supplied');
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('reports a wrong password as bad credentials, not as a keychain error', async () => {
    breakKeychain();
    const mods = load();
    const createService = jest.fn().mockRejectedValue(new mods.PyiCloudFailedLoginException('bad'));
    const { deps, err, exit } = makeDeps(mods, { interactive: false, createService });

    // Before the fix the stale-password cleanup re-threw the keychain error here.
    await mods.runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt'], deps);

    expect(err[0]).toBe('Bad username or password for u@x.com');
    // Non-interactive: no retry password is available, so it stops with a usage error.
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('--delete-from-keyring warns and continues', async () => {
    breakKeychain();
    const mods = load();
    const { deps, err, exit } = makeDeps(mods, { interactive: false });

    await mods.runCli(
      ['--username', 'u@x.com', '--password', 'pw', '--no-encrypt', '--delete-from-keyring'],
      deps,
    );

    expect(err).toEqual(['Keychain unavailable; nothing deleted.']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  // Default run: encryption ON and no --encryption-key-file, so the session
  // key would live in the keychain. Must stop with a usage error naming the
  // flags that avoid it, never silently write the session in plaintext.
  it.each([
    ['non-interactive (-n)', false, ['-n']],
    ['interactive', true, []],
  ])(
    'stops the default (encrypted) run with exit 2 and names the flags, %s',
    async (_label, interactive, extra) => {
      breakKeychain();
      const mods = load();
      const { deps, err, exit, confirm, createService } = makeDeps(mods, { interactive });

      await mods.runCli(['--username', 'u@x.com', '--password', 'pw', ...extra], deps);

      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(2);
      expect(err).toHaveLength(2);
      expect(err[0]).toMatch(/^Session encryption is on, .*OS keychain, which is unavailable \(/);
      expect(err[0]).not.toContain('\n');
      expect(err[1]).toBe(
        'Re-run with --encryption-key-file <path> (a base64-encoded 32-byte key) ' +
          'or --no-encrypt (plaintext session; debugging only).',
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(createService).not.toHaveBeenCalled();
    },
  );

  it('stops the default (encrypted) interactive run before asking for the password', async () => {
    breakKeychain();
    const mods = load();
    const secrets = new mods.SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');
    const { deps, err, exit, createService } = makeDeps(mods, { interactive: true, secrets });

    await mods.runCli(['--username', 'u@x.com'], deps);

    expect(prompt).not.toHaveBeenCalled();
    expect(err[1]).toContain('--encryption-key-file <path>');
    expect(exit).toHaveBeenCalledWith(2);
    expect(createService).not.toHaveBeenCalled();
  });

  it('does not need the keychain with --encryption-key-file', async () => {
    breakKeychain();
    const mods = load();
    const { deps, err, exit, createService } = makeDeps(mods, { interactive: false });

    await mods.runCli(
      ['--username', 'u@x.com', '--password', 'pw', '--encryption-key-file', '/k'],
      deps,
    );

    expect(err).toEqual([]);
    expect(createService).toHaveBeenCalledWith('u@x.com', 'pw', false, true, '/k');
    expect(exit).toHaveBeenCalledWith(0);
  });
});

describe('runCli — keychain readable but not writable', () => {
  /** A keychain that reports "no entry" but rejects every write (e.g. locked). */
  function readOnlyKeychain(): void {
    const backend = memoryBackend();
    backend.setPassword.mockImplementation(() =>
      Promise.reject(new Error('Cannot create an item in a locked collection')),
    );
    mockKeyring(backend);
  }

  it('stops with exit 2 when create() cannot store a new session key', async () => {
    readOnlyKeychain();
    const mods = load();
    // Mirrors main.ts: IcloudAuthService.create resolves the key via SessionKeyService.
    const sessionKey = new mods.SessionKeyService();
    const createService = jest.fn(
      async (accountName: string, _pw: string, _cn: boolean, encrypt: boolean, keyFile: string) => {
        await sessionKey.resolveKey({
          accountName,
          encrypt,
          encryptionKeyFile: keyFile || undefined,
        });
        return makeApi();
      },
    );
    const made = makeDeps(mods, { interactive: false, createService });

    await mods.runCli(['--username', 'u@x.com', '--password', 'pw'], made.deps);

    expect(createService).toHaveBeenCalled();
    expect(made.err[0]).toContain('locked collection');
    expect(made.err[1]).toContain('--encryption-key-file <path>');
    expect(made.exit).toHaveBeenCalledWith(2);
  });

  it('warns instead of failing when the offered password save is rejected', async () => {
    readOnlyKeychain();
    const mods = load();
    const { deps, err, exit, confirm } = makeDeps(mods, { interactive: true });

    await mods.runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt'], deps);

    expect(confirm).toHaveBeenCalledWith('Save password in keyring?');
    expect(err).toEqual(['Keychain unavailable; password not saved.']);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
