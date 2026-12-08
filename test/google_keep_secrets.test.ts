import assert from 'node:assert/strict';
import test from 'node:test';

import { googleKeepStateStorageKey, restoreGoogleKeepToken } from '../src/google_keep_secrets';

test('sync metadata keys are vault-scoped and deterministic', () => {
  const a = googleKeepStateStorageKey('/home/user/VaultA');
  const b = googleKeepStateStorageKey('/home/user/VaultB');
  assert.notEqual(a, b, 'different vaults never share a sync key');
  assert.equal(googleKeepStateStorageKey('/home/user/VaultA'), a, 'same vault, same key');
  assert.match(a, /^my-board:google-keep-sync:v1:[0-9a-f]+$/);
  assert.equal(googleKeepStateStorageKey(''), 'my-board:google-keep-sync:v1');
});

function harness(initial?: Record<string, unknown>) {
  const record = { ...(initial ?? {}) };
  const secrets = new Map<string, string>();
  let writes = 0;
  let removals = 0;
  let failWrite = false;
  let failRemove = false;
  let failGet = false;
  let failSet = false;
  const storage = {
    getSecret: (id: string): string | null => {
      if (failGet) throw new Error('read failure');
      return secrets.has(id) ? secrets.get(id)! : null;
    },
    setSecret: (id: string, value: string): void => {
      if (failSet) throw new Error('write failure');
      secrets.set(id, value);
    },
  };
  const legacy = {
    write: (value: Record<string, unknown>): void => {
      if (failWrite) throw new Error('metadata write failure');
      writes += 1;
      for (const key of Object.keys(record)) delete record[key];
      Object.assign(record, value);
    },
    remove: (): void => {
      if (failRemove) throw new Error('metadata remove failure');
      removals += 1;
      for (const key of Object.keys(record)) delete record[key];
    },
  };
  return {
    record,
    secrets,
    storage,
    legacy,
    writes: () => writes,
    removals: () => removals,
    setFailures: (values: { write?: boolean; remove?: boolean; get?: boolean; set?: boolean }) => {
      failWrite = !!values.write;
      failRemove = !!values.remove;
      failGet = !!values.get;
      failSet = !!values.set;
    },
  };
}

const KEY = 'my-board-google-keep-master-token';

test('migrates a legacy token and removes it from shared metadata', () => {
  const h = harness({ email: 'user@example.test', token: 'mt.legacy-token', cursor: 'c1' });
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, 'mt.legacy-token');
  assert.equal(result.warning, undefined);
  assert.equal(h.secrets.get(KEY), 'mt.legacy-token');
  assert.equal(Object.hasOwn(h.record, 'token'), false);
  assert.equal(h.record.email, 'user@example.test');
  assert.equal(h.record.cursor, 'c1');
  assert.equal(h.writes(), 1);
});

test('uses an existing secret and scrubs a legacy plaintext duplicate', () => {
  const h = harness({ email: 'user@example.test', token: 'mt.old-token' });
  h.secrets.set(KEY, 'mt.current-token');
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, 'mt.current-token');
  assert.equal(Object.hasOwn(h.record, 'token'), false);
  assert.equal(h.writes(), 1);
});

test('an explicitly stored empty secret does not resurrect a legacy token', () => {
  const h = harness({ email: 'user@example.test', token: 'mt.disconnected-token' });
  h.secrets.set(KEY, '');
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, '');
  assert.equal(result.warning, undefined);
  assert.equal(Object.hasOwn(h.record, 'token'), false);
  assert.equal(h.secrets.get(KEY), '');
});

test('fails closed when SecretStorage is unavailable', () => {
  const h = harness({ email: 'user@example.test', token: 'mt.legacy-token' });
  const result = restoreGoogleKeepToken(h.record, undefined, h.legacy, KEY);
  assert.equal(result.token, '');
  assert.equal(result.warning, 'secret-unavailable');
  assert.equal(Object.hasOwn(h.record, 'token'), false);
});

test('fails closed when SecretStorage rejects the migration', () => {
  const h = harness({ token: 'mt.legacy-token' });
  h.setFailures({ set: true });
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, '');
  assert.equal(result.warning, 'migration-failed');
  assert.equal(Object.hasOwn(h.record, 'token'), false);
});

test('removes the legacy record if writing scrubbed metadata fails', () => {
  const h = harness({ token: 'mt.legacy-token', email: 'user@example.test' });
  h.setFailures({ write: true });
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, 'mt.legacy-token');
  assert.equal(Object.keys(h.record).length, 0);
  assert.equal(h.removals(), 1);
});

test('does not return a token if neither metadata rewrite nor removal can scrub it', () => {
  const h = harness({ token: 'mt.legacy-token' });
  h.setFailures({ write: true, remove: true });
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, '');
  assert.equal(result.warning, 'legacy-cleanup-failed');
  assert.equal(h.record.token, 'mt.legacy-token');
});

test('handles a SecretStorage read error without falling back to plaintext', () => {
  const h = harness({ token: 'mt.legacy-token', email: 'user@example.test' });
  h.setFailures({ get: true });
  const result = restoreGoogleKeepToken(h.record, h.storage, h.legacy, KEY);
  assert.equal(result.token, '');
  assert.equal(result.warning, 'secret-read-failed');
  assert.equal(Object.hasOwn(h.record, 'token'), false);
});
