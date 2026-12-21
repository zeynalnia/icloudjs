/* eslint-disable @typescript-eslint/no-require-imports -- jest.isolateModules needs a synchronous require() */
/**
 * cli-keychain-unavailable.spec.ts — `runCli` when keytar cannot be loaded.
 *
 * Uses the REAL SecretsService over a keytar whose native binding is missing,
 * so the CLI sees exactly what an end user without a built keytar sees. The
 * CLI, the secrets service and the exception classes are required from one
 * isolated module registry so `instanceof` checks line up.
 */
import type { CliApi, CliDeps } from '../src/cli/fmip-cli';

type Isolated = {
  runCli: typeof import('../src/cli/fmip-cli').runCli;
  SecretsService: typeof import('../src/secrets/secrets.service').SecretsService;
  PyiCloudFailedLoginException: typeof import('../src/exceptions/icloud.exceptions').PyiCloudFailedLoginException;
};

function loadWithBrokenKeytar(): Isolated {
  jest.doMock('keytar', () => {
    throw new Error("Cannot find module '../build/Release/keytar.node'");
  });
  let mods!: Isolated;
  jest.isolateModules(() => {
    mods = {
      runCli: require('../src/cli/fmip-cli').runCli,
      SecretsService: require('../src/secrets/secrets.service').SecretsService,
      PyiCloudFailedLoginException: require('../src/exceptions/icloud.exceptions')
        .PyiCloudFailedLoginException,
    };
  });
  return mods;
}

afterEach(() => {
  jest.resetModules();
  jest.dontMock('keytar');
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
  secrets: InstanceType<Isolated['SecretsService']>,
  opts: { interactive: boolean; createService?: jest.Mock },
) {
  const err: string[] = [];
  const exit = jest.fn((_code: number) => undefined as never);
  const confirm = jest.fn(async () => true);
  const createService = opts.createService ?? jest.fn(async () => makeApi());
  const deps: CliDeps = {
    createService: createService as never,
    secrets,
    sessionKey: {} as never, // unused: every run passes --no-encrypt
    stdin: jest.fn(async () => ''),
    confirm,
    exit: exit as unknown as (code: number) => never,
    log: () => undefined,
    errlog: (l: string) => err.push(l),
    interactive: opts.interactive,
  };
  return { deps, err, exit, confirm, createService };
}

describe('runCli — keychain unavailable (keytar failed to load)', () => {
  it('succeeds with --password --no-encrypt -n (the documented workaround)', async () => {
    const { runCli, SecretsService } = loadWithBrokenKeytar();
    const { deps, exit } = makeDeps(new SecretsService(), { interactive: true });

    await runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt', '-n'], deps);

    expect(exit).toHaveBeenCalledWith(0);
  });

  it('succeeds interactively with --password and does not offer to save', async () => {
    const { runCli, SecretsService } = loadWithBrokenKeytar();
    const { deps, exit, confirm } = makeDeps(new SecretsService(), { interactive: true });

    await runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt'], deps);

    expect(confirm).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('prompts for the password interactively when none is given', async () => {
    const { runCli, SecretsService } = loadWithBrokenKeytar();
    const secrets = new SecretsService();
    const prompt = jest
      .spyOn(
        secrets as unknown as { promptForPassword: () => Promise<string> },
        'promptForPassword',
      )
      .mockResolvedValue('typed-pw');
    const { deps, exit, createService } = makeDeps(secrets, { interactive: true });

    await runCli(['--username', 'u@x.com', '--no-encrypt'], deps);

    expect(prompt).toHaveBeenCalledWith('u@x.com');
    expect(createService).toHaveBeenCalledWith('u@x.com', 'typed-pw', false, false, '');
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('explains the keychain failure before "No password supplied" when non-interactive', async () => {
    const { runCli, SecretsService } = loadWithBrokenKeytar();
    const { deps, err, exit } = makeDeps(new SecretsService(), { interactive: false });

    await runCli(['--username', 'u@x.com', '--no-encrypt'], deps);

    expect(err[0]).toContain('The OS keychain is unavailable');
    expect(err).toContain('No password supplied');
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('reports a wrong password as bad credentials, not as a keychain error', async () => {
    const { runCli, SecretsService, PyiCloudFailedLoginException } = loadWithBrokenKeytar();
    const createService = jest.fn().mockRejectedValue(new PyiCloudFailedLoginException('bad'));
    const { deps, err, exit } = makeDeps(new SecretsService(), {
      interactive: false,
      createService,
    });

    // Before the fix the stale-password cleanup re-threw the keychain error here.
    await runCli(['--username', 'u@x.com', '--password', 'pw', '--no-encrypt'], deps);

    expect(err[0]).toBe('Bad username or password for u@x.com');
    // Non-interactive: no retry password is available, so it stops with a usage error.
    expect(exit).toHaveBeenCalledWith(2);
  });
});
