import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { initializeTursoSchema } from './_tursoSchema.js';
import { createTursoKv } from './_tursoKv.js';
import { STORAGE_SCRIPT_IDS, storageOperation } from './_storageScriptIds.js';
import { MOVE_CLOTHES } from './_clothesMove.js';
import { SAVE_CLOTHES } from './_bonClothes.js';
import { SAVE_LIFE_ENTRY } from './_bonLife.js';
import { READ_PHOTO, READ_WEAR_PAGE } from './_clothesReads.js';
import { READ_PHOTO_SIZES, MIGRATE_PHOTO } from './_clothesPhotoStorage.js';
import { READ_MAKE_QUOTA } from './_outlookMakeQuota.js';

let client: Client, kv: ReturnType<typeof createTursoKv>, now: number;
beforeEach(async () => {
  client = createClient({ url: 'file::memory:' });
  await initializeTursoSchema(client);
  now = Date.now(); kv = createTursoKv(client, () => now);
});
afterEach(() => { vi.restoreAllMocks(); client.close(); });

it('updates large snapshots in place across UTF-8 boundaries and preserves SET and expiry semantics', async () => {
  const chunk = '日历📆'.repeat(9000);
  const first = { data: chunk + '🌞' + chunk };
  await kv.set('snapshot', first, { ex: 10 });
  const open = client.transaction.bind(client);
  const bytes: number[] = [];
  vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await open(mode);
    const execute = tx.execute.bind(tx);
    vi.spyOn(tx, 'execute').mockImplementation(async statement => {
      if (typeof statement !== 'string' && Array.isArray(statement.args) && statement.args[1] instanceof Uint8Array)
        bytes.push(statement.args[1].length);
      return execute(statement);
    });
    return tx;
  });
  for (const data of [chunk + '🌜' + chunk, chunk + chunk, '新' + chunk + chunk, chunk + chunk + '尾']) {
    expect(await kv.set('snapshot', { data }, { xx: true, keepTtl: true })).toBe('OK');
    expect(await kv.get('snapshot')).toEqual({ data });
  }
  expect(bytes.length).toBeGreaterThanOrEqual(3);
  expect(bytes.every(n => n < 100)).toBe(true);
  now += 10_000;
  expect(await kv.get('snapshot')).toBeNull();
  await kv.set('snapshot', first, { ex: 10 });
  await kv.set('snapshot', first);
  now += 10_000;
  expect(await kv.get('snapshot')).toEqual(first);
});

describe('Turso network recovery', () => {
  it('rolls back a partial increment before retrying and keeps queued writes serialized', async () => {
    await kv.set('counter', 0);
    const open = client.transaction.bind(client);
    let attempts = 0;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(client, 'transaction').mockImplementation(async mode => {
      const tx = await open(mode);
      if (++attempts === 1) {
        const batch = tx.batch.bind(tx);
        vi.spyOn(tx, 'batch').mockImplementationOnce(async statements => {
          await batch(statements);
          throw new TypeError('fetch failed');
        });
      }
      return tx;
    });
    expect(await Promise.all([kv.incr('counter'), kv.incr('counter')])).toEqual([1, 2]);
    expect(attempts).toBe(3);
    expect(await kv.get('counter')).toBe(2);
    expect(warning.mock.calls).toEqual([['[turso-transaction-retry]', '{"write":true,"phase":"working","attempt":1}']]);
  });

  it.each([false, true])('never replays an ambiguous write commit (already committed: %s)', async committed => {
    await kv.set('counter', 0);
    const open = client.transaction.bind(client);
    const failure = new TypeError('fetch failed');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const transactions = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
      const tx = await open(mode);
      const commit = tx.commit.bind(tx);
      vi.spyOn(tx, 'commit').mockImplementationOnce(async () => {
        if (committed) await commit();
        throw failure;
      });
      return tx;
    });
    await expect(kv.incr('counter')).rejects.toBe(failure);
    expect(transactions).toHaveBeenCalledTimes(1);
    transactions.mockRestore();
    expect(await kv.get('counter')).toBe(committed ? 1 : 0);
  });

  it('retries a read even when its closing commit response is lost', async () => {
    await kv.set('value', { preserved: true });
    const open = client.transaction.bind(client);
    let attempts = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(client, 'transaction').mockImplementation(async mode => {
      const tx = await open(mode);
      if (++attempts === 1) {
        const commit = tx.commit.bind(tx);
        vi.spyOn(tx, 'commit').mockImplementationOnce(async () => {
          await commit();
          throw new TypeError('fetch failed');
        });
      }
      return tx;
    });
    expect(await kv.get('value')).toEqual({ preserved: true });
    expect(attempts).toBe(2);
  });

  it('bounds retries before opening a transaction and does not retry validation errors', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('network failure', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
    const transactions = vi.spyOn(client, 'transaction').mockRejectedValue(failure);
    await expect(kv.set('value', 1)).rejects.toBe(failure);
    expect(transactions).toHaveBeenCalledTimes(3);
    transactions.mockRestore();
    const validationTransactions = vi.spyOn(client, 'transaction');
    await expect(kv.set('value', 1, { ex: -1 })).rejects.toThrow('expiry');
    expect(validationTransactions).toHaveBeenCalledTimes(1);
  });
});

describe('Turso storage contract', () => {
  it('batches string reads in one snapshot and preserves ordering, expiry and namespaces', async () => {
    await kv.mset({ 'account:a:value': { amount: 123 }, 'account:b:value': 'other', text: 'kept' });
    await kv.set('expired', 'old', { ex: 1 });
    await kv.hset('hash', { one: 1 });
    now += 1001;
    const open = client.transaction.bind(client);
    const reads: unknown[] = [];
    const transactions = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
      const tx = await open(mode);
      const execute = tx.execute.bind(tx);
      vi.spyOn(tx, 'execute').mockImplementation(async statement => { reads.push(statement); return execute(statement); });
      return tx;
    });
    expect(await kv.mget('text', 'account:a:value', 'missing', 'expired', 'hash', 'text')).toEqual([
      'kept', { amount: 123 }, null, null, null, 'kept',
    ]);
    expect(transactions).toHaveBeenCalledTimes(1);
    expect(reads).toHaveLength(1);
    expect(await kv.mget()).toEqual([]);
    expect(await kv.mget(...Array.from({ length: 1001 }, (_, i) => `missing:${i}`), 'text')).toEqual([
      ...Array(1001).fill(null), 'kept',
    ]);
  });
  it('preserves wire values, hash fields, account namespaces and missing values', async () => {
    const fixtures = { text: 'abc', number: 42, null: null, jsonString: '"quoted"', zeroPrefix: '001', large: '9007199254740993', object: { a: [1, null] } };
    await kv.mset(fixtures);
    expect(await kv.mget(...Object.keys(fixtures), 'missing')).toEqual(['abc', 42, null, 'quoted', '001', '9007199254740993', { a: [1, null] }, null]);
    await kv.hset('account:a:items', { one: { revision: 'v1' }, two: 'raw' });
    expect(await kv.hgetall('account:b:items')).toBeNull();
    expect(await kv.hset('account:a:items', { one: { revision: 'v2' }, three: 3 })).toBe(1);
    expect(await kv.hgetall('account:a:items')).toEqual({ one: { revision: 'v2' }, two: 'raw', three: 3 });
    expect(await kv.hdel('account:a:items', 'one', 'two', 'three')).toBe(3);
    expect(await kv.hgetall('account:a:items')).toBeNull();
    expect(await kv.del('absent', 'text', 'text')).toBe(1);
  });
  it('honors NX, session expiry, rate-limit TTL and replacing types', async () => {
    expect(await kv.set('session', { user: 'a' }, { nx: true, ex: 10 })).toBe('OK');
    expect(await kv.set('session', { user: 'b' }, { nx: true })).toBeNull();
    now += 10_001;
    expect(await kv.get('session')).toBeNull();
    expect(await kv.set('session', { user: 'b' }, { nx: true })).toBe('OK');
    await kv.set('attempts', 0, { ex: 10 });
    expect(await Promise.all(Array.from({ length: 20 }, () => kv.incr('attempts')))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    now += 10_001;
    expect(await kv.get('attempts')).toBeNull();
    await kv.hset('replace', { field: 1 });
    await kv.set('replace', 'text');
    await expect(kv.hgetall('replace')).rejects.toThrow('type mismatch');
    expect((await client.execute("SELECT * FROM storage_hash WHERE key='replace'")).rows).toEqual([]);
  });
  it('serializes competing revisions, preserves receipts, and rolls back rejected writes', async () => {
    const save = (revision: string, receipt: string, expected = '') => kv.eval(SAVE_CLOTHES,
      ['items', receipt, 'items', ''], ['id', expected, revision, JSON.stringify({ revision }), '', '[]', revision]);
    const outcomes = await Promise.all([save('v1', 'request1'), save('v2', 'request2')]);
    expect(outcomes.map(row => (row as number[])[0])).toEqual([1, 0]);
    expect(await save('v1', 'request1')).toEqual([1, { revision: 'v1' }]);
    expect(await save('v2', 'request1')).toEqual([-3, '']);
    await kv.hset('broken-receipt', { field: 1 });
    await expect(save('v3', 'broken-receipt', 'v1')).rejects.toThrow('type mismatch');
    expect(await kv.hget('items', 'id')).toEqual({ revision: 'v1' });
    await kv.set('bad-counter', 'no');
    await expect(kv.incr('bad-counter')).rejects.toThrow('integer');
    expect(await kv.get('bad-counter')).toBe('no');
  });
  it('moves clothing cities atomically, preserves all other fields, and safely replays receipts', async () => {
    const one = { id: 'one', revision: 'a', name: '衬衫', photoId: 'photo', status: '可穿', warmth: 3, extra: { note: '保留' } };
    const two = { id: 'two', revision: 'b', name: '长裤', status: '收起', storageCity: { name: '广州' } };
    await kv.hset('items', { one, two, other: { revision: 'untouched' } });
    await kv.hset('history', { old: { items: [one, two] } });
    const city = { name: '北京', latitude: 39.9, longitude: 116.4, source: 'manual' };
    const checks = [{ id: 'one', revision: 'a' }, { id: 'two', revision: 'b' }];
    const args = [JSON.stringify(checks), JSON.stringify(city), 'moved', 'signature'];
    const result = await kv.eval(MOVE_CLOTHES, ['items', 'move-receipt'], args);
    expect(result).toEqual([1, { items: [{ ...one, revision: 'moved', storageCity: city }, { ...two, revision: 'moved', storageCity: city }] }]);
    expect(await kv.hget('items', 'other')).toEqual({ revision: 'untouched' });
    expect(await kv.hget('history', 'old')).toEqual({ items: [one, two] });
    const later = { ...one, revision: 'later', name: '新名称' };
    await kv.hset('items', { one: later });
    expect(await kv.eval(MOVE_CLOTHES, ['items', 'move-receipt'], args)).toEqual(result);
    expect(await kv.hget('items', 'one')).toEqual(later);
    expect(await kv.eval(MOVE_CLOTHES, ['items', 'move-receipt'], [...args.slice(0, 3), 'different'])).toEqual([-3, '']);
    expect(await kv.eval(MOVE_CLOTHES, ['items', 'clear-receipt'], [JSON.stringify([{ id: 'two', revision: 'moved' }]), 'null', 'cleared', 'clear'])).toEqual([1, { items: [{ id: 'two', revision: 'cleared', name: '长裤', status: '收起' }] }]);
  });
  it('rejects an entire move when any item changed, disappeared, or was discarded', async () => {
    const one = { id: 'one', revision: 'a', status: '可穿', photoId: 'photo' };
    const two = { id: 'two', revision: 'b', status: '可穿' };
    const checks = JSON.stringify([{ id: 'one', revision: 'a' }, { id: 'two', revision: 'b' }]);
    for (const bad of [undefined, { ...two, revision: 'changed' }, { ...two, status: '已丢弃' }, { ...two, deleted: true }]) {
      await kv.del('items'); await kv.hset('items', { one, ...(bad ? { two: bad } : {}) });
      expect(await kv.eval(MOVE_CLOTHES, ['items', 'conflict-receipt'], [checks, 'null', 'next', 'sig'])).toEqual([0, '']);
      expect(await kv.hget('items', 'one')).toEqual(one);
      expect(await kv.get('conflict-receipt')).toBeNull();
    }
    await kv.hset('items', { one, two });
    const outcomes = await Promise.all(['first', 'second'].map(id => kv.eval(MOVE_CLOTHES, ['items', id], [checks, 'null', id, id])));
    expect(outcomes.map(value => (value as unknown[])[0])).toEqual([1, 0]);
    expect((await kv.hget<{ revision: string }>('items', 'two'))?.revision).toBe('first');
  });
  it('merges shared makeup, preserves omitted fields and checks revisions atomically', async () => {
    await kv.hset('life', { day: { revision: 'v0', text: 'old', body: { weight: 50 } } });
    const save = (base: string, revision: string, makeupBase: string) => kv.eval(SAVE_LIFE_ENTRY, ['life', 'symptoms'],
      ['day', base, revision, JSON.stringify({ revision, text: 'new', makeup: { revision: makeupBase, face: true, eyes: false } }), 'daily', 'shared']);
    expect(await save('v0', 'v1', '')).toEqual([1, { revision: 'v1', text: 'new', body: { weight: 50 }, makeup: { revision: 'v1', face: true, eyes: false } }]);
    expect(await kv.hget('symptoms', 'day')).toEqual({ revision: 'v1', text: 'new', body: { weight: 50 } });
    expect((await save('v1', 'v2', '') as number[])[0]).toBe(0);
    expect((await save('v0', 'v1', '') as number[])[0]).toBe(1);
  });
  it('filters history in SQL and preserves conditional photo reads and migration TTL', async () => {
    const records = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i), { date: `2026-01-${String(i + 1).padStart(2, '0')}`, items: [{ photoId: 'photo-1' }] }]));
    await kv.hset('wear', records);
    expect((await kv.eval<string[], unknown[]>(READ_WEAR_PAGE, ['wear'], ['2026-12-31', 'history'])).length).toBe(30);
    expect(await kv.eval(READ_WEAR_PAGE, ['wear'], ['2025-01-01', 'history'])).toEqual([]);
    await kv.hset('items', { one: { photoId: 'photo-1' }, invalid: { photoId: 'photo_bad' } });
    await kv.set('photo:photo-1', 'data:image/png;base64,abc', { ex: 10 });
    await kv.set('photo:photo_bad', 'data:image/png;base64,abc');
    const [etag, photo] = await kv.eval<string[], string[]>(READ_PHOTO, ['photo:photo-1'], ['[]']);
    expect(photo).toBe('data:image/png;base64,abc');
    expect(await kv.eval(READ_PHOTO, ['photo:photo-1'], [JSON.stringify([`"${etag}"`])])).toEqual([etag, '']);
    expect(await kv.eval(READ_PHOTO_SIZES, ['items', 'wear', 'photo:'], ['0'])).toEqual([['photo-1', 25]]);
    const reference = JSON.stringify({ validator: etag, key: 'r2/photo-1' });
    expect((await kv.eval<string[], number[]>(MIGRATE_PHOTO, ['photo:photo-1'], [etag, reference]))[0]).toBe(1);
    expect(await kv.eval(READ_PHOTO, ['photo:photo-1'], ['["*"]'])).toEqual([etag, '']);
    now += 10_001;
    expect(await kv.get('photo:photo-1')).toBeNull();
  });
  it('reads rolling Make quota without spending calls or mutating history, including the release boundary', async () => {
    expect(await kv.eval(READ_MAKE_QUOTA, ['quota'], [now])).toEqual([0, 0]);
    await client.execute({ sql: "INSERT INTO storage_keys(key,kind,value,expires_at) VALUES ('quota','zset',NULL,?)", args: [now + 10000] });
    await client.batch(Array.from({ length: 201 }, (_, i) => ({ sql: "INSERT INTO storage_zset(key,member,score) VALUES ('quota',?,?)", args: [String(i), now + i] })));
    expect(await kv.eval(READ_MAKE_QUOTA, ['quota'], [now - 1])).toEqual([201, now + 1]);
    expect(await kv.eval(READ_MAKE_QUOTA, ['quota'], [now])).toEqual([200, now + 1]);
    expect(await kv.eval(READ_MAKE_QUOTA, ['quota'], [now + 1])).toEqual([199, 0]);
    expect((await client.execute("SELECT COUNT(*) AS count FROM storage_zset WHERE key='quota'")).rows[0].count).toBe(201);
    expect((await client.execute("SELECT expires_at FROM storage_keys WHERE key='quota'")).rows[0].expires_at).toBe(now + 10000);
    now += 10001;
    expect(await kv.eval(READ_MAKE_QUOTA, ['quota'], [0])).toEqual([0, 0]);
  });
  it('has an exact reviewed port for every existing Lua script and rejects unknown scripts', () => {
    const found = new Set<string>();
    for (const name of readdirSync(new URL('.', import.meta.url), { recursive: true }).map(String).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
      const file = ts.createSourceFile(name, readFileSync(new URL(name, import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node) && (node.text.includes('redis.call(')||node.text.includes('redis.error_reply('))) {
          expect(() => storageOperation(node.text)).not.toThrow(); found.add(node.text.trim());
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    // Retain the retired email-lock port for old stored jobs; daily email is disabled.
    const active = new Set([...found].map(script => storageOperation(script)));
    expect(Object.values(STORAGE_SCRIPT_IDS).filter(operation => !active.has(operation))).toEqual(['release-email']);
    expect(() => kv.eval('return 1', [], [])).toThrow('Unsupported');
  });
});
