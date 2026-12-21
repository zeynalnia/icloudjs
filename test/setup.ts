import nock from 'nock';

// Block all real network access during tests; mocks must explicitly allow.
nock.disableNetConnect();

afterEach(() => {
  nock.cleanAll();
});

// Jest gives every test file a fresh module registry (so a fresh nock instance),
// but the Node core `http`/`https` modules are shared across files. nock 14
// patches them through @mswjs/interceptors, whose agent wrapping makes the
// OLDEST still-applied interceptor own each socket. Without this restore, the
// first suite's nock (with an empty interceptor list) keeps handling requests
// for every later suite and rejects them with NetConnectNotAllowedError.
// See nock's README, "Memory issues with Jest".
afterAll(() => {
  nock.restore();
});
