import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../account.js', import.meta.url), 'utf8');
const start = source.indexOf('async function load()');
const end = source.indexOf('async function releaseDevice', start);
assert.ok(start >= 0 && end > start);

function fixture() {
  const requests = [], rendered = [], messages = [];
  const ctx = {
    account: null, config: null, security: null, accountLoadVersion: 0,
    el: {orderMessage: {}},
    sendMessage({type}) {
      return new Promise((resolve, reject) => requests.push({type, resolve, reject}));
    },
    renderAccount() { rendered.push([ctx.account.authenticated, ctx.account.user?.email, ctx.config.id, ctx.security.devices[0]]); },
    message(_node, text) { messages.push(text); },
  };
  const load = vm.runInNewContext(source.slice(start, end) + '\nload', ctx);
  return {
    load, requests, rendered, messages,
    resolveBase(startAt, id, authenticated) {
      assert.equal(requests[startAt].type, 'GPTLOCK_GET_STATE');
      assert.equal(requests[startAt + 1].type, 'GPTLOCK_ACCOUNT_CONFIG');
      requests[startAt].resolve({account: {authenticated, user: authenticated ? {email: id} : undefined}});
      requests[startAt + 1].resolve({id});
    },
  };
}

const settled = () => new Promise(setImmediate);

test('a late older devices read cannot restore devices after a newer signed-out snapshot', async () => {
  const f = fixture();
  const old = f.load();
  f.resolveBase(0, 'old@example.invalid', true);
  await settled();
  assert.equal(f.requests[2].type, 'GPTLOCK_ACCOUNT_SECURITY');
  const latest = f.load();
  f.resolveBase(3, 'signed-out', false);
  await latest;
  f.requests[2].resolve({security: {devices: ['obsolete'], sessions: []}});
  await old;
  assert.deepEqual(f.rendered, [[false, undefined, 'signed-out', undefined]]);
});

test('a stale refresh cannot overwrite the new account or request separate devices', async () => {
  const f = fixture();
  const old = f.load();
  const latest = f.load();
  f.resolveBase(2, 'new@example.invalid', true);
  await settled();
  assert.equal(f.requests[4].type, 'GPTLOCK_ACCOUNT_SECURITY');
  f.requests[4].resolve({security: {devices: ['current'], sessions: []}});
  await latest;
  f.resolveBase(0, 'old@example.invalid', true);
  await settled();
  const unexpected = f.requests.at(5);
  if (unexpected) unexpected.resolve({security: {devices: ['obsolete'], sessions: []}});
  await old;
  assert.equal(f.requests.length, 5);
  assert.deepEqual(f.rendered, [[true, 'new@example.invalid', 'new@example.invalid', 'current']]);
});

test('only the current refresh reports an error, and a later retry can render', async () => {
  const f = fixture();
  const old = f.load();
  const latest = f.load();
  f.requests[2].reject(new Error('current failure'));
  await latest;
  f.requests[0].reject(new Error('obsolete failure'));
  await old;
  assert.deepEqual(f.messages, ['current failure']);
  const retry = f.load();
  f.resolveBase(4, 'signed-out', false);
  await retry;
  assert.deepEqual(f.rendered, [[false, undefined, 'signed-out', undefined]]);
});
