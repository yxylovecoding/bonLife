import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeTursoSchema } from './_tursoSchema.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const uinA = '1000000000000000042';
const uinB = '1000000000000000043';
const passwordSalt = '00112233445566778899aabbccddeeff';
const passwordHash = 'a'.repeat(128);
let client: Client;let testDbDir:string,testDbURL:string;

const fixtureMonths = {
  '2026-12': [
    { date: '2026-12-28', projects: ['游泳'], completed: true, effort: 'normal' },
    { date: '2026-12-29', projects: ['跑步', '骑行'], completed: true, effort: 'normal' },
    { date: '2026-12-30', projects: ['游泳'], completed: false, effort: 'normal' },
    { date: '2026-12-31', projects: [], completed: true, effort: 'rest' },
  ],
  '2027-01': [
    { date: '2027-01-01', projects: ['骑行'], completed: true, effort: 'normal' },
    { date: '2027-01-02', projects: [], completed: false, effort: 'normal' },
    { date: '2027-01-03', projects: ['徒步'], completed: true, effort: 'easy', note: 'fixture-keep' },
    { date: '2027-01-04', projects: ['游泳'], completed: true, effort: 'normal' },
    { date: '2027-01-05', projects: ['游泳'], completed: true, effort: 'normal' },
  ],
};

function account(username: string) {
  return {
    accountId: randomBytes(16).toString('hex'), username, passwordSalt, passwordHash,
    passwordAlgorithm: 'scrypt-v1' as const, createdAt: '2026-09-01T00:00:00.000Z',
  };
}

function version(user: ReturnType<typeof account>) {
  return createHash('sha256').update(JSON.stringify(['account:v3', user.accountId, user.username, user.passwordSalt, user.passwordHash])).digest('hex');
}

function request(method: string, body?: unknown, headers: Record<string, string> = {}, query: Record<string, string> = {}) {
  return {
    method, body, query,
    headers: { host: 'bills.test', origin: 'https://bills.test', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as VercelRequest;
}

function response() {
  const result = { status: 200, body: undefined as unknown, headers: {} as Record<string, string | number | string[]> };
  const res = {
    status(code: number) { result.status = code; return res; },
    json(body: unknown) { result.body = body; return res; },
    setHeader(name: string, value: string | number | readonly string[]) { result.headers[name] = value; return res; },
    end() { return res; },
  };
  return { res: res as unknown as VercelResponse, result };
}

async function call(endpoint: (req: VercelRequest, res: VercelResponse) => Promise<unknown>, req: VercelRequest) {
  const { res, result } = response();
  await endpoint(req, res);
  return result;
}

async function load() {
  const storage = await import('./_storage.js');
  const auth = (await import('./auth.js')).default;
  const bind = (await import('./_bonfitBindRoute.js')).default;
  const agent = (await import('./_bonfitAgentRoute.js')).default;
  const core = await import('./_bonfitBind.js');
  const identity = await import('./_bonfitAgentAuth.js');
  const writeGrant = await import('./_bonfitWriteGrant.js');
  const training = await import('./_bonfitTraining.js');
  return { kv: storage.kv, auth, bind, agent, ...core, ...identity, ...writeGrant, ...training };
}

async function seed(kv: Awaited<ReturnType<typeof load>>['kv'], user = account('bonfit-write-user')) {
  const token = randomBytes(32).toString('hex');
  await kv.set(`auth:account:v2:${createHash('sha256').update(user.username).digest('hex')}`, user);
  await kv.set(`auth:session:${createHash('sha256').update(token).digest('hex')}`, {
    kind: 'account', accountId: user.accountId, username: user.username, version: version(user),
    expiresAt: Date.now() + 86_400_000,
  });
  return { user, cookie: `bonbills-session=${token}` };
}

async function writeTraining(accountId: string) {
  const { authorizeAccountScope, runAccountRequest } = await import('./_accountScope.js');
  const { kv } = await import('./_accountKv.js');
  const { entriesKey, LIFE_SETTINGS_KEY } = await import('./_bonLife.js');
  await runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    await kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision: 'settings-1', projects: [
      { key: '游泳', name: '游泳', notes: '', rotation: false },
      { key: '徒步', name: '徒步', notes: '', rotation: false },
      { key: '跑步', name: '跑步', notes: '', rotation: false },
      { key: '骑行', name: '骑行', notes: '', rotation: false },
      { key: '瑜伽', name: '瑜伽', notes: '', rotation: false },
    ] } });
    const fields2026: Record<string, unknown> = {};
    const fields2027: Record<string, unknown> = {};
    for (const [month, days] of Object.entries(fixtureMonths)) {
      const target = month === '2026-12' ? fields2026 : fields2027;
      for (const day of days) {
        target[`training:${day.date}`] = {
          text: day.note ?? '',
          revision: `rev-${day.date}`,
          ...(day.date === '2027-01-03' ? { skin: { note: 'keep-skin' } } : {}),
          training: {
            plan: day.projects.join('\n'), projects: day.projects,
            effort: day.effort, completed: day.completed, mode: 'manual',
          },
        };
      }
    }
    await kv.hset(entriesKey(2026), fields2026);
    await kv.hset(entriesKey(2027), fields2027);
  });
  return {
    readEntry: (field: string, year = 2027) => runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      return kv.hget<Record<string, unknown> | null>(entriesKey(year), field);
    }),
    readRaw: (key: string) => runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      return kv.get(key);
    }),
    listPreviewKeys: () => runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      const rows = await client.execute("SELECT key FROM storage_keys WHERE key LIKE '%bonfit:minitool-preview:v1:%'");
      return rows.rows.map(row => String(row.key));
    }),
    updateEntry: (field: string, value: unknown, year = 2027) => runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await kv.hset(entriesKey(year), { [field]: value });
    }),
    updateSettings: (revision: string) => runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision, projects: [
        { key: '游泳', name: '游泳', notes: '', rotation: false },
        { key: '徒步', name: '徒步', notes: '', rotation: false },
        { key: '跑步', name: '跑步', notes: '', rotation: false },
        { key: '骑行', name: '骑行', notes: '', rotation: false },
        { key: '瑜伽', name: '瑜伽', notes: '', rotation: false },
      ] } });
    }),
  };
}

beforeEach(async () => {
  vi.resetModules();
  testDbDir=mkdtempSync(join(process.cwd(),'.c10-test-'));testDbURL='file:'+join(testDbDir,'training.db');
  client = createClient({ url: testDbURL });
  await initializeTursoSchema(client);
  await client.execute("INSERT INTO storage_meta VALUES ('verified_migration','fixture')");
  mocks.create.mockReset();
  mocks.create.mockReturnValue(client);
  vi.stubEnv('STORAGE_BACKEND', 'turso');
  vi.stubEnv('STORAGE_MAINTENANCE', '');
  vi.stubEnv('TURSO_DATABASE_URL', 'libsql://synthetic.example');
  vi.stubEnv('TURSO_AUTH_TOKEN', 'synthetic-token');
  vi.stubEnv('TURSO_MIGRATION_ID', 'fixture');
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('SYNC_SECRET', '');
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', '');
  vi.stubEnv('BONFIT_READONLY_SECRET', '');
  vi.stubEnv('BONFIT_READONLY_WX_UIN', '');
  vi.stubEnv('BONFIT_MINITOOL_SECRET', '');
  vi.stubEnv('BONFIT_MINITOOL_WRITE_SUBJECTS', '');
  vi.stubEnv('RENDER', '');
});

afterEach(() => {
  client.close();rmSync(testDbDir,{recursive:true,force:true});
  vi.unstubAllEnvs();
});

describe('BonFit 二期小工具：专用写授权、预览与只读拒绝', () => {
  async function setup(key: string) {
    const api = await load();
    vi.stubEnv('BONFIT_MINITOOL_SECRET', key);
    const a = await seed(api.kv);
    const send = (uin: string, appuin: string, action: string, extra: Record<string, unknown> = {}) => {
      const body = { action, appuin, ...extra };
      const signature = api.signBonfitIdentity(key, uin, body, Math.floor(Date.now() / 1000))!;
      return call(api.agent, request('POST', body, { 'x-bonfit-identity': signature }));
    };
    const issue = async () => {
      const issued = await call(api.bind, request('POST', { action: 'issue-minitool' }, { cookie: a.cookie }));
      expect(issued.status).toBe(200);
      return (issued.body as { code: string }).code;
    };
    const bind = async (uin: string, appuin: string) => {
      const code = await issue();
      expect((await send(uin, appuin, 'bind-minitool', { code })).status).toBe(200);
    };
    const bindingId = async (subject: string) => {
      const binding = await api.kv.get<{ bindingId: string }>(api.wxBindKey(subject));
      return binding!.bindingId;
    };
    const grant = (id: string) => call(api.bind, request('POST', { action: 'grant-write', bindingId: id }, { cookie: a.cookie }));
    const revokeGrant = (id: string) => call(api.bind, request('POST', { action: 'revoke-write', bindingId: id }, { cookie: a.cookie }));
    return { api, a, send, issue, bind, bindingId, grant, revokeGrant };
  }

  it('月历按网页规则展示未来运动，不保存、不算完成、不混入项目查询', async () => {
    const { a, send, bind } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const { readEntry } = await writeTraining(a.user.accountId);
    const { authorizeAccountScope, runAccountRequest } = await import('./_accountScope.js');
    const { kv } = await import('./_accountKv.js');
    const { LIFE_SETTINGS_KEY } = await import('./_bonLife.js');
    const clock = vi.spyOn(await import('./_lifeDone.js'), 'shanghaiDay').mockReturnValue('2026-12-25');
    try {
      await runAccountRequest(async () => {
        authorizeAccountScope(a.user.accountId);
        await kv.hset(LIFE_SETTINGS_KEY, { trainingPlan: { rules: [{ key: '跑步', weekdays: [6] }] } });
      });
      const range = { start_date: '2026-12-01', end_date: '2026-12-31' };
      const month = await send(uinA, '201', 'query-bonfit', range);
      expect(month.status).toBe(200);
      const days = (month.body as { days: { date: string }[] }).days;
      expect(days.find(d => d.date === '2026-12-26')).toEqual({
        date: '2026-12-26', completed: false, effort: 'normal', projects: [{ name: '跑步' }],
      });
      expect(days.filter(d => d.date < '2026-12-25')).toHaveLength(0);
      expect(days.find(d => d.date === '2026-12-31')).toMatchObject({ effort: 'rest' });
      expect(days.find(d => d.date === '2026-12-30')).toMatchObject({ completed: false, projects: [{ name: '游泳' }] });
      expect(await readEntry('training:2026-12-26', 2026)).toBeNull();
      // BonLife uses the existing calendar contract for a selected day as well.
      const subject = `mt:201:${uinA}`;
      const single = await (await import('./_bonfitTraining.js')).queryBonfit(subject,
        { startDate: '2026-12-26', endDate: '2026-12-26' }, true, false, true);
      expect(single.status).toBe(200);
      expect(single.body.days).toContainEqual({ date: '2026-12-26', completed: false,
        effort: 'normal', projects: [{ name: '跑步' }] });
      expect(await readEntry('training:2026-12-26', 2026)).toBeNull();

      const filtered = await send(uinA, '201', 'query-bonfit', { ...range, project: '跑步' });
      expect(JSON.stringify(filtered.body)).not.toContain('2026-12-26');
    } finally { clock.mockRestore(); }
  });

  it('跨度边界：366天13月顺序读取，367天零月读，中途失败停止且不写', async () => {
    const { api, a, send, bind } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const { readEntry } = await writeTraining(a.user.accountId);
    const training = await import('./_bonfitTraining.js');
    const original = training.queryBonfit;
    const calls: { startDate: string; endDate: string }[] = [];
    let active = 0, maxActive = 0, failedMonth = '';
    const spy = vi.spyOn(training, 'queryBonfit').mockImplementation(async (uin, input, existingOnly, includeCacheScope) => {
      if (failedMonth && input.startDate.startsWith(failedMonth)) { calls.push({ startDate: input.startDate, endDate: input.endDate }); return { status: 503, body: { code: 'UPSTREAM' } }; }
      calls.push({ startDate: input.startDate, endDate: input.endDate });
      active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 0));
      const result = await original(uin, input, existingOnly, includeCacheScope);
      active--;
      return result;
    });
    const accepted = await send(uinA, '201', 'query-bonfit', { start_date: '2026-12-31', end_date: '2027-12-31', project: '游泳' });
    expect(accepted.status).toBe(200);
    expect(calls).toHaveLength(13);
    expect(maxActive).toBe(1);
    expect(calls[0].startDate).toBe('2026-12-31');
    expect(calls[12].startDate).toBe('2027-12-01');
    const before = calls.length;
    const rejected = await send(uinA, '201', 'query-bonfit', { start_date: '2026-12-30', end_date: '2027-12-31', project: '游泳' });
    expect(rejected).toMatchObject({ status: 400, body: { code: 'INVALID' } });
    expect(calls).toHaveLength(before);
    const failureStart = calls.length;
    failedMonth = '2027-02';
    const failed = await send(uinA, '201', 'query-bonfit', { start_date: '2026-12-31', end_date: '2027-12-31', project: '游泳' });
    expect(failed).toMatchObject({ status: 503, body: { code: 'UPSTREAM' } });
    expect(calls.slice(failureStart).filter(call => call.startDate >= '2027-03')).toHaveLength(0);
    expect(calls.slice(failureStart).filter(call => call.startDate.startsWith('2027-02'))).toHaveLength(1);
    expect(maxActive).toBe(1);
    expect(await readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-2027-01-03', training: { projects: ['徒步'] } });
    spy.mockRestore();
  });

  it('按日期和项目查询：同日混合只计匹配项、跨月单记录可聚合、失败不报零', async () => {
    const { api, a, send, bind } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const { readEntry, updateEntry } = await writeTraining(a.user.accountId);
    await updateEntry('training:2027-01-03', { text: '', revision: 'rev-mixed', training: {
      plan: '游泳\n跑步', projects: ['游泳', '跑步'], completed: true, effort: 'normal', mode: 'manual',
    } });
    const mixed = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-03', end_date: '2027-01-03', project: '游泳' });
    expect((mixed.body as { days: Array<{ date: string; projects: { name: string }[] }> }).days).toEqual([
      { date: '2027-01-03', projects: [{ name: '游泳' }], completed: true, effort: 'normal' },
    ]);
    const crossMonth = await send(uinA, '201', 'query-bonfit', { start_date: '2026-12-29', end_date: '2027-01-31', project: '游泳' });
    expect(crossMonth.status).toBe(200);
    expect((crossMonth.body as { days: Array<{ date: string; projects: { name: string }[]; completed: boolean }> }).days.filter(day => day.completed).map(day => ({
      date: day.date, projects: day.projects.map(item => item.name),
    }))).toEqual([
      { date: '2027-01-03', projects: ['游泳'] },
      { date: '2027-01-04', projects: ['游泳'] },
      { date: '2027-01-05', projects: ['游泳'] },
    ]);
    const swimming = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-04', end_date: '2027-01-05', project: '游泳' });
    expect(swimming.status).toBe(200);
    expect((swimming.body as { days: Array<{ date: string; projects: { name: string }[] }> }).days.map(day => ({
      date: day.date, projects: day.projects.map(item => item.name),
    }))).toEqual([
      { date: '2027-01-04', projects: ['游泳'] },
      { date: '2027-01-05', projects: ['游泳'] },
    ]);
    await updateEntry('training:2027-01-04', { text: '', revision: 'rev-duplicate', training: {
      plan: '游泳\n游泳', projects: ['游泳', '游泳'], completed: true, effort: 'normal', mode: 'manual',
    } });
    const duplicate = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-04', end_date: '2027-01-04', project: '游泳' });
    expect((duplicate.body as { days: Array<{ projects: { name: string }[] }> }).days[0].projects.map(item => item.name)).toEqual(['游泳']);
    const hiking = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-03', end_date: '2027-01-03', project: '徒步' });
    expect((hiking.body as { days: unknown[] }).days).toEqual([]);
    const noMatch = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-03', end_date: '2027-01-03', project: '骑行' });
    expect(noMatch.body).toMatchObject({ bound: true, days: [], count: 0 });
    const reversed = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-05', end_date: '2027-01-03', project: '游泳' });
    expect(reversed).toMatchObject({ status: 400 });
    for (const input of [
      { start_date: '2027-01-03', end_date: '2027-01-03', project: '游泳', identity: 'other' },
      { start_date: '2027-01-03', end_date: '2027-01-03', project: 1 },
    ]) expect((await send(uinA, '201', 'query-bonfit', input)).status).toBe(403);
    expect(await readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-mixed', training: { projects: ['游泳', '跑步'] } });
  });

  it('cacheScope：同一绑定两种状态、两个月及成功空月一致，不泄露身份、不新增认证', async () => {
    const { api, a, send, bind } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    await writeTraining(a.user.accountId);
    const status = await send(uinA, '201', 'connection-status');
    const scope = (status.body as { cacheScope: string }).cacheScope;
    expect(scope).toMatch(/^bfcs1_[0-9a-f]{64}$/);
    const binding = await api.kv.get<{ bindingId: string }>(api.wxBindKey(`mt:201:${uinA}`));
    expect(scope).not.toContain(a.user.accountId);
    expect(scope).not.toContain(binding!.bindingId);
    expect(scope).not.toContain(uinA);
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, writable: false, cacheScope: scope });
    for (const month of ['2026-12', '2027-01', '2027-03']) {
      const result = await send(uinA, '201', 'query-bonfit', { start_date: month + '-01', end_date: month + '-31' });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ cacheScope: scope, bound: true });
      expect(result.headers['Cache-Control']).toBe('private, no-store');
      if (month === '2027-03') expect(result.body).toEqual({ cacheScope: scope, bound: true, count: 0, days: [] });
    }
    expect((await send(uinB, '201', 'connection-status')).body).toEqual({ connected: false, canBind: true });
    expect((await send(uinB, '201', 'query-bonfit', { start_date: '2027-01-01', end_date: '2027-01-31' })).body)
      .toMatchObject({ code: 'UNBOUND' });
  });

  it('cacheScope：四维单变量对照与真实重绑，跨工具和跨用户不混用', async () => {
    const { api, a, send, bind, bindingId } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const subject = `mt:201:${uinA}`;
    const binding = (await api.kv.get<import('./_bonfitBind.js').WxBinding>(api.wxBindKey(subject)))!;
    const { calendarBindingState } = await import('./_bonfitCacheScope.js');
    const scope = (state: ReturnType<typeof calendarBindingState>) => state.status === 'ok' ? state.cacheScope : '';
    const original = scope(calendarBindingState(subject, binding));
    const varied = [
      scope(calendarBindingState(`mt:202:${uinA}`, binding)),
      scope(calendarBindingState(`mt:201:${uinB}`, binding)),
      scope(calendarBindingState(subject, { ...binding, bonAccountId: 'b'.repeat(32) })),
      scope(calendarBindingState(subject, { ...binding, bindingId: '00000000-0000-4000-8000-000000000000' })),
    ];
    expect(new Set([original, ...varied]).size).toBe(5);
    await bind(uinA, '202');
    await bind(uinB, '201');
    const before = (await send(uinA, '201', 'connection-status')).body;
    expect((await send(uinA, '202', 'connection-status')).body).not.toEqual(before);
    expect((await send(uinB, '201', 'connection-status')).body).not.toEqual(before);
    expect(await api.revokeAccountBinding(a.user.accountId, await bindingId(subject))).toBe('revoked');
    await bind(uinA, '201');
    const sameAccount = (await send(uinA, '201', 'connection-status')).body;
    expect(sameAccount).not.toEqual(before);
    const other = await seed(api.kv, account('scope-other-account'));
    expect(await api.revokeAccountBinding(a.user.accountId, await bindingId(subject))).toBe('revoked');
    const issued = await api.issueBindCode(other.user.accountId, Date.now(), 'approved-tool');
    expect((await send(uinA, '201', 'bind-minitool', { code: issued.code })).status).toBe(200);
    expect((await send(uinA, '201', 'connection-status')).body).not.toEqual(sameAccount);
    expect(a.user.accountId).not.toBe(other.user.accountId);
  });

  it.each(['same-account', 'other-account', 'unbind', 'read-revoked'] as const)(
    'cacheScope：实际库读月中 %s，丢弃固定旧绑定的结果和标识', async mode => {
      const { api, a, send, bind, bindingId } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
      await bind(uinA, '201');
      const stored = await writeTraining(a.user.accountId);
      const subject = `mt:201:${uinA}`;
      const originalEntry = await stored.readEntry('training:2027-01-03');
      let reached!: () => void;
      let release!: () => void;
      const reading = new Promise<void>(resolve => { reached = resolve; });
      const paused = new Promise<void>(resolve => { release = resolve; });
      const hgetall = api.kv.hgetall.bind(api.kv);
      const spy = vi.spyOn(api.kv, 'hgetall').mockImplementation(async (...args) => {
        const result = await hgetall(...args);
        if (args[0] === `account:${a.user.accountId}:bonlife:entries:v1:2027`) {
          reached();
          await paused;
        }
        return result;
      });
      const pending = send(uinA, '201', 'query-bonfit', { start_date: '2027-01-01', end_date: '2027-01-31' });
      try {
        await reading;
        if (mode === 'read-revoked') {
          const binding = (await api.kv.get<import('./_bonfitBind.js').WxBinding>(api.wxBindKey(subject)))!;
          await api.kv.set(api.wxBindKey(subject), { ...binding, modules: ['log'], writeModules: [] });
        } else {
          expect(await api.revokeAccountBinding(a.user.accountId, await bindingId(subject))).toBe('revoked');
          if (mode === 'same-account') await bind(uinA, '201');
          if (mode === 'other-account') {
            const other = await seed(api.kv, account('race-other-account'));
            const issued = await api.issueBindCode(other.user.accountId, Date.now(), 'approved-tool');
            expect((await send(uinA, '201', 'bind-minitool', { code: issued.code })).status).toBe(200);
          }
        }
      } finally {
        release();
        spy.mockRestore();
      }
      const result = await pending;
      expect(result.status).toBe(mode === 'unbind' || mode === 'read-revoked' ? 403 : 409);
      expect(result.body).toMatchObject({ code: mode === 'unbind' ? 'UNBOUND' : mode === 'read-revoked' ? 'READ_REVOKED' : 'CONFLICT' });
      expect(result.body).not.toHaveProperty('days');
      expect(result.body).not.toHaveProperty('cacheScope');
      expect(await stored.readEntry('training:2027-01-03')).toEqual(originalEntry);
      expect(await stored.listPreviewKeys()).toEqual([]);
    });

  it('cacheScope：状态读取中重绑，不能返回旧绑定标识', async () => {
    const { api, a, send, bind, bindingId } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const subject = `mt:201:${uinA}`;
    const id = await bindingId(subject);
    let reached!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const get = api.kv.get.bind(api.kv);
    let first = true;
    const spy = vi.spyOn(api.kv, 'get').mockImplementation(async (...args) => {
      const result = await get(...args);
      if (first && args[0] === api.wxBindKey(subject)) {
        first = false;
        reached();
        await paused;
      }
      return result;
    });
    const pending = send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' });
    try {
      await reading;
      expect(await api.revokeAccountBinding(a.user.accountId, id)).toBe('revoked');
      await bind(uinA, '201');
    } finally { release(); spy.mockRestore(); }
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'CONFLICT' });
    expect(result.body).not.toHaveProperty('cacheScope');
    expect(result.body).not.toHaveProperty('writable');
  });

  it('cacheScope：只撤写权不换可读范围，撤读权拒绝状态及月历且不查账号数据', async () => {
    const { api, send, bind, bindingId, grant, revokeGrant } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    const subject = `mt:201:${uinA}`;
    const id = await bindingId(subject);
    expect((await grant(id)).status).toBe(200);
    const first = (await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body as { cacheScope: string };
    expect((await revokeGrant(id)).status).toBe(200);
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toMatchObject({ cacheScope: first.cacheScope, writable: false });
    const binding = (await api.kv.get<import('./_bonfitBind.js').WxBinding>(api.wxBindKey(subject)))!;
    await api.kv.set(api.wxBindKey(subject), { ...binding, modules: ['log'], writeModules: [] });
    const spy = vi.spyOn(api.kv, 'hgetall');
    try {
      expect((await send(uinA, '201', 'connection-status')).body).toMatchObject({ code: 'READ_REVOKED' });
      const month = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-01', end_date: '2027-01-31' });
      expect(month.status).toBe(403);
      expect(month.body).toMatchObject({ code: 'READ_REVOKED' });
      expect(month.body).not.toHaveProperty('cacheScope');
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('cacheScope：客户端自报不能选择分区，旧只读路由原结构不变，原页可忽略新字段', async () => {
    const { api, a, send, bind } = await setup('bfmt1_' + randomBytes(32).toString('hex'));
    await bind(uinA, '201');
    await writeTraining(a.user.accountId);
    for (const action of ['connection-status', 'query-bonfit']) {
      const result = await send(uinA, '201', action, { cacheScope: 'bfcs1_client_self_reported',
        ...(action === 'query-bonfit' ? { start_date: '2027-01-01', end_date: '2027-01-31' } : {}) });
      expect(result.status).toBe(403);
      expect(result.body).not.toHaveProperty('cacheScope');
      expect(result.body).not.toHaveProperty('days');
    }
    const reader = 'bfro1_' + randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_READONLY_SECRET', reader);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinA);
    expect(await api.consumeBindCode(uinA, (await api.issueBindCode(a.user.accountId)).code)).toBe('bound');
    const legacy = (body: Record<string, unknown>) => call(api.agent, request('POST', body, {
      'x-bonfit-identity': api.signBonfitIdentity(reader, uinA, body, Math.floor(Date.now() / 1000))!,
    }));
    expect((await legacy({ action: 'connection-status' })).body).toEqual({ connected: true, canBind: false });
    expect((await legacy({ action: 'connection-status', capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, writable: false });
    const oldMonth = await legacy({ action: 'query-bonfit', start_date: '2027-01-01', end_date: '2027-01-31' });
    const newMonth = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-01', end_date: '2027-01-31' });
    const { cacheScope: ignored, ...withoutScope } = newMonth.body as Record<string, unknown>;
    expect(ignored).toBeTruthy();
    expect(oldMonth.body).toEqual(withoutScope);
    expect(oldMonth.body).not.toHaveProperty('cacheScope');
  });

  it('合法入口路由：网页签发一次性码 → 小工具签名绑定 → 旧状态请求不回可写字段', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const api = await load();
    vi.stubEnv('BONFIT_MINITOOL_SECRET', key);
    vi.stubEnv('VERCEL', '');
    const a = await seed(api.kv);
    const issued = await call(api.auth, request('POST', { action: 'issue-minitool' }, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { app: 'bonfit-bind' }));
    expect(issued.status).toBe(200);
    const code = (issued.body as { code: string }).code;
    const bindBody = { action: 'bind-minitool', appuin: '201', code };
    const bindSignature = api.signBonfitIdentity(key, uinA, bindBody, Math.floor(Date.now() / 1000))!;
    const bound = await call(api.auth, request('POST', bindBody, { 'x-bonfit-identity': bindSignature }, { app: 'bonfit-agent' }));
    expect(bound.status).toBe(200);
    expect(bound.body).toEqual({ bound: true });
    expect((await call(api.auth, request('POST', { action: 'connection-status', appuin: '201' }, {}, { app: 'bonfit-agent' }))).status).toBe(401);
  });

  it('两个月实读与只读拒写：夹具逐日一致，未授权/跨工具/跨用户均不能预览或写入', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const { api, a, send, bind } = await setup(key);
    await bind(uinA, '201');
    const stored = await writeTraining(a.user.accountId);

    expect((await send(uinA, '201', 'connection-status')).body).toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/) });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: false });
    expect((await send(uinA, '201', 'connection-status', { capability: 'other' })).status).toBe(400);

    const dec = await send(uinA, '201', 'query-bonfit', { start_date: '2026-12-01', end_date: '2026-12-31' });
    expect(dec.status).toBe(200);
    expect((dec.body as { days: Array<{ date: string; projects: { name: string }[]; completed: boolean; effort: string }> }).days.map(day => ({
      date: day.date, projects: day.projects.map(item => item.name), completed: day.completed, effort: day.effort,
    }))).toEqual(fixtureMonths['2026-12']);
    const jan = await send(uinA, '201', 'query-bonfit', { start_date: '2027-01-01', end_date: '2027-01-31' });
    expect(jan.status).toBe(200);
    expect((jan.body as { days: Array<{ date: string; projects: { name: string }[]; completed: boolean; effort: string }> }).days.map(day => ({
      date: day.date, projects: day.projects.map(item => item.name), completed: day.completed, effort: day.effort,
    }))).toEqual(fixtureMonths['2027-01'].map(day => ({ date: day.date, projects: day.projects, completed: day.completed, effort: day.effort })));

    // 默认只读：预览和提交均拒绝，不产生预览、不落库、不建游客。
    const preview = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(preview.status).toBe(403);
    expect(preview.body).toMatchObject({ code: 'READ_ONLY' });
    const commit = await send(uinA, '201', 'commit-bonfit-day', { preview_id: '00000000-0000-4000-8000-000000000000' });
    expect(commit.status).toBe(403);
    expect(commit.body).toMatchObject({ code: 'READ_ONLY' });
    expect((await send(uinA, '201', 'cancel-bonfit-preview', { preview_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-2027-01-03', text: 'fixture-keep', training: { projects: ['徒步'], effort: 'easy' } });
    expect(await stored.listPreviewKeys()).toEqual([]);
    expect(await api.kv.get('auth:wx-guest:v1:mt:201:' + uinA)).toBeNull();

    // 跨工具、跨用户不能继承绑定或权限。
    expect((await send(uinA, '202', 'query-bonfit', { start_date: '2026-12-01', end_date: '2026-12-31' })).status).toBe(403);
    expect((await send(uinB, '201', 'query-bonfit', { start_date: '2026-12-01', end_date: '2026-12-31' })).status).toBe(403);
    expect((await send(uinB, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' })).status).toBe(403);
  });

  it('显式授权后可预览与取消：前后为月历单日结构且不带备注，取消零写入，确认后只保存一次', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const { api, a, send, bind, bindingId, grant, revokeGrant } = await setup(key);
    await bind(uinA, '201');
    const stored = await writeTraining(a.user.accountId);
    const subject = `mt:201:${uinA}`;
    const id = await bindingId(subject);
    const granted = await grant(id);
    expect(granted.status).toBe(200);
    expect(granted.body).toMatchObject({ granted: true, scope: 'day-edit-v1' });
    const grantVersion = (granted.body as { version: string }).version;
    const grantRecord = await api.kv.get<Record<string, unknown>>(api.writeGrantKey(subject));
    expect(grantRecord).toMatchObject({ subject, bindingId: id, accountId: a.user.accountId, scope: 'day-edit-v1', version: grantVersion, revokedAt: null });
    const listed = await call(api.bind, request('GET', undefined, { cookie: a.cookie }, { write: '1' }));
    expect((listed.body as { bindings: Array<{ bindingId: string; writeGrant: Record<string, unknown> }> }).bindings[0]).toMatchObject({
      bindingId: id, writeGrant: { applicable: true, authorized: true, scope: 'day-edit-v1', version: grantVersion, revokedAt: null },
    });

    expect((await send(uinA, '201', 'connection-status')).body).toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/) });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: true });

    // 新增预览：1 月 3 日徒步加游泳，前后值不带备注，未写运动记录。
    const added = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(added.status).toBe(200);
    expect(Object.keys(added.body as Record<string, unknown>).sort()).toEqual(['after', 'before', 'date', 'expiresAt', 'op', 'preview_id']);
    expect(added.body).toMatchObject({
      date: '2027-01-03', op: 'add',
      before: { date: '2027-01-03', projects: ['徒步'], completed: true, rest: false },
      after: { date: '2027-01-03', projects: ['徒步', '游泳'], completed: true, rest: false },
    });
    expect(JSON.stringify(added.body)).not.toContain('fixture-keep');
    const addedId = (added.body as { preview_id: string }).preview_id;
    expect(addedId).toMatch(/^[0-9a-f-]{36}$/);
    const expiresAt = (added.body as { expiresAt: number }).expiresAt;
    expect(expiresAt).toBeGreaterThan(Date.now() + 590_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 601_000);
    const record = await stored.readRaw(`bonfit:minitool-preview:v1:${addedId}`);
    expect(record).toMatchObject({
      kind: 'minitool-day', subject, bindingId: id, accountId: a.user.accountId, grantVersion,
      date: '2027-01-03', op: 'add', project: '游泳', projectKey: '游泳', baseRevision: 'rev-2027-01-03', text: 'fixture-keep',
      record: { projects: ['徒步', '游泳'], effort: 'easy', completed: true, mode: 'manual' },
    });
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-2027-01-03', text: 'fixture-keep', training: { projects: ['徒步'], effort: 'easy' } });
    expect(await api.kv.get(`bonfit:preview:v1:${addedId}`)).toBeNull();

    // 取消后预览删除且运动记录不变。
    expect((await send(uinA, '201', 'cancel-bonfit-preview', { preview_id: addedId })).body).toEqual({ cancelled: true });
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${addedId}`)).toBeNull();
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-2027-01-03', training: { projects: ['徒步'], effort: 'easy' } });

    // 替换与删除夹具用例。
    const replaced = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'replace', project: '徒步', replacement: '跑步' });
    expect(replaced.body).toMatchObject({
      before: { projects: ['徒步'] }, after: { projects: ['跑步'] },
    });
    expect((await send(uinA, '201', 'cancel-bonfit-preview', { preview_id: (replaced.body as { preview_id: string }).preview_id })).body).toEqual({ cancelled: true });
    const removed = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'remove', project: '徒步' });
    expect(removed.body).toMatchObject({
      before: { projects: ['徒步'], completed: true }, after: { projects: [], completed: false, rest: false },
    });
    const removedId = (removed.body as { preview_id: string }).preview_id;

    // 单次保存：确认后写入一次并消费预览，保留备注与其他字段；重复提交不再写入。
    const commit = await send(uinA, '201', 'commit-bonfit-day', { preview_id: removedId });
    expect(commit.status).toBe(200);
    expect(commit.body).toEqual({ committed: true, day: { date: '2027-01-03', projects: [], completed: false, rest: false } });
    const saved = await stored.readEntry('training:2027-01-03') as Record<string, unknown>;
    expect(saved).toMatchObject({
      text: 'fixture-keep', skin: { note: 'keep-skin' },
      training: { projects: [], completed: false, effort: 'easy', mode: 'manual' },
    });
    expect(saved.revision).not.toBe('rev-2027-01-03');
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${removedId}`)).toBeNull();
    const replay = await send(uinA, '201', 'commit-bonfit-day', { preview_id: removedId });
    expect(replay.status).toBe(400);
    expect(replay.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(await stored.readEntry('training:2027-01-03')).toEqual(saved);

    // 无变化、未知项目、休息日、计划日都不产生可提交预览。
    const unchanged = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-04', op: 'add', project: '游泳' });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toEqual({ written: false, reason: 'unchanged' });
    const unknown = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '拳击' });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({ written: false, reason: 'unknown' });
    const restDay = await send(uinA, '201', 'preview-bonfit-day', { date: '2026-12-31', op: 'add', project: '游泳' });
    expect(restDay.status).toBe(409);
    const plannedDay = await send(uinA, '201', 'preview-bonfit-day', { date: '2026-12-30', op: 'add', project: '瑜伽' });
    expect(plannedDay.status).toBe(409);
    expect(await stored.listPreviewKeys()).toEqual([]);

    // 撤销授权后立即只读；撤销绑定后拒绝。
    expect((await revokeGrant(id)).body).toEqual({ revoked: true });
    const afterRevokeList = await call(api.bind, request('GET', undefined, { cookie: a.cookie }, { write: '1' }));
    expect((afterRevokeList.body as { bindings: Array<{ writeGrant: Record<string, unknown> }> }).bindings[0].writeGrant)
      .toMatchObject({ applicable: true, authorized: false, revokedAt: expect.any(String) });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: false });
    const afterRevoke = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(afterRevoke.status).toBe(403);
    expect(afterRevoke.body).toMatchObject({ code: 'READ_ONLY' });
    expect((await grant(id)).status).toBe(200);
    expect(await api.revokeAccountBinding(a.user.accountId, id)).toBe('revoked');
    const unbound = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(unbound.status).toBe(403);
    expect(unbound.body).toMatchObject({ code: 'UNBOUND' });
  });

  it('跨工具隔离与旧只读签名：写授权不迁移，旧读密钥不能预览', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const { api, a, send, bind, bindingId, grant } = await setup(key);
    await bind(uinA, '201');
    await bind(uinA, '202');
    await writeTraining(a.user.accountId);
    const id201 = await bindingId(`mt:201:${uinA}`);
    const id202 = await bindingId(`mt:202:${uinA}`);
    expect((await grant(id201)).status).toBe(200);
    expect((await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' })).status).toBe(200);
    const other = await send(uinA, '202', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(other.status).toBe(403);
    expect(other.body).toMatchObject({ code: 'READ_ONLY' });
    expect((await send(uinA, '202', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: false });

    // 旧只读密钥即使主体被写白名单命中也不能预览。
    const reader = 'bfro1_' + randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_READONLY_SECRET', reader);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinA);
    vi.stubEnv('BONFIT_MINITOOL_WRITE_SUBJECTS', `mt:201:${uinA}`);
    const body = { action: 'preview-bonfit-day', date: '2027-01-03', op: 'add', project: '游泳' };
    const signature = api.signBonfitIdentity(reader, uinA, body, Math.floor(Date.now() / 1000))!;
    const rejected = await call(api.agent, request('POST', body, { 'x-bonfit-identity': signature }));
    expect(rejected.status).toBe(403);
    expect(rejected.body).toMatchObject({ code: 'READ_ONLY' });
    // 撤销写授权后，显式白名单仍只对精确主体生效。
    expect((await grant(id202)).status).toBe(200);
    expect((await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' })).status).toBe(200);
  });

  it('单次保存、撤权、过期与并发：竞争最多一次，冲突不覆盖云端记录', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const { api, a, send, bind, bindingId, grant, revokeGrant } = await setup(key);
    await bind(uinA, '201');
    const stored = await writeTraining(a.user.accountId);
    const subject = `mt:201:${uinA}`;
    const id = await bindingId(subject);
    expect((await grant(id)).status).toBe(200);
    const preview = (extra: Record<string, unknown>) => send(uinA, '201', 'preview-bonfit-day', extra);
    const commit = (previewId: string) => send(uinA, '201', 'commit-bonfit-day', { preview_id: previewId });
    const cancel = (previewId: string) => send(uinA, '201', 'cancel-bonfit-preview', { preview_id: previewId });
    const dayView = async (date: string) => {
      const res = await send(uinA, '201', 'query-bonfit', { start_date: date, end_date: date });
      const days = (res.body as { days: Array<{ date: string; projects: { name: string }[]; completed: boolean; effort: string }> }).days;
      const day = days.find(item => item.date === date);
      return day ? { projects: day.projects.map(item => item.name), completed: day.completed, effort: day.effort } : null;
    };

    // 夹具顺序：1 月 3 日徒步 → 新增游泳 → 游泳改跑步 → 删除跑步。
    const add1 = await preview({ date: '2027-01-03', op: 'add', project: '游泳' });
    expect(add1.body).toMatchObject({ after: { projects: ['徒步', '游泳'] } });
    const committed1 = await commit((add1.body as { preview_id: string }).preview_id);
    expect(committed1.status).toBe(200);
    expect(committed1.body).toEqual({ committed: true, day: { date: '2027-01-03', projects: ['徒步', '游泳'], completed: true, rest: false } });
    expect(await dayView('2027-01-03')).toEqual({ projects: ['徒步', '游泳'], completed: true, effort: 'easy' });
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({
      text: 'fixture-keep', skin: { note: 'keep-skin' },
      training: { projects: ['徒步', '游泳'], effort: 'easy', completed: true, mode: 'manual' },
    });

    const replaced = await preview({ date: '2027-01-03', op: 'replace', project: '游泳', replacement: '跑步' });
    expect(replaced.body).toMatchObject({ before: { projects: ['徒步', '游泳'] }, after: { projects: ['徒步', '跑步'] } });
    expect((await commit((replaced.body as { preview_id: string }).preview_id)).body)
      .toMatchObject({ committed: true, day: { projects: ['徒步', '跑步'] } });
    expect(await dayView('2027-01-03')).toEqual({ projects: ['徒步', '跑步'], completed: true, effort: 'easy' });

    const removed = await preview({ date: '2027-01-03', op: 'remove', project: '跑步' });
    expect(removed.body).toMatchObject({ before: { projects: ['徒步', '跑步'] }, after: { projects: ['徒步'] } });
    expect((await commit((removed.body as { preview_id: string }).preview_id)).body)
      .toMatchObject({ committed: true, day: { projects: ['徒步'] } });
    expect(await dayView('2027-01-03')).toEqual({ projects: ['徒步'], completed: true, effort: 'easy' });

    // 双击同一预览并发提交：只成功一次，项目只增加一次。
    const race = await preview({ date: '2027-01-03', op: 'add', project: '游泳' });
    const raceId = (race.body as { preview_id: string }).preview_id;
    const [raceA, raceB] = await Promise.all([commit(raceId), commit(raceId)]);
    expect([raceA.status, raceB.status].sort()).toEqual([200, 400]);
    expect(await dayView('2027-01-03')).toEqual({ projects: ['徒步', '游泳'], completed: true, effort: 'easy' });

    // 提交与取消并发：只有一个终态，记录与胜出操作一致。
    const mixed = await preview({ date: '2027-01-03', op: 'add', project: '瑜伽' });
    const mixedId = (mixed.body as { preview_id: string }).preview_id;
    const [commitResult, cancelResult] = await Promise.all([commit(mixedId), cancel(mixedId)]);
    expect([commitResult.status, cancelResult.status].sort()).toEqual([200, 400]);
    const afterMixed = await dayView('2027-01-03');
    expect(afterMixed?.projects).toEqual(commitResult.status === 200 ? ['徒步', '游泳', '瑜伽'] : ['徒步', '游泳']);
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${mixedId}`)).toBeNull();

    // 撤销授权后旧预览不能提交；重新授权也不认旧版本预览。
    const revokedPreview = await preview({ date: '2027-01-03', op: 'remove', project: '游泳' });
    const revokedId = (revokedPreview.body as { preview_id: string }).preview_id;
    expect((await revokeGrant(id)).body).toEqual({ revoked: true });
    const denied = await commit(revokedId);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'READ_ONLY' });
    expect(await dayView('2027-01-03')).toEqual(afterMixed);
    expect((await grant(id)).status).toBe(200);
    const stale = await commit(revokedId);
    expect(stale.status).toBe(403);
    expect(stale.body).toMatchObject({ code: 'READ_ONLY' });
    const staleAgain = await commit(revokedId);
    expect(staleAgain.status).toBe(400);
    expect(staleAgain.body).toMatchObject({ code: 'NOT_FOUND' });

    // 网页抢先修改：版本冲突返回 CONFLICT，不覆盖云端新记录，旧预览失效。
    const conflictPreview = await preview({ date: '2027-01-03', op: 'add', project: '骑行' });
    const conflictId = (conflictPreview.body as { preview_id: string }).preview_id;
    await stored.updateEntry('training:2027-01-03', {
      text: 'web-note', revision: 'rev-web-1',
      training: { plan: '徒步', projects: ['徒步'], effort: 'normal', completed: true, mode: 'manual' },
    });
    const conflict = await commit(conflictId);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'CONFLICT' });
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-web-1', text: 'web-note', training: { projects: ['徒步'] } });
    expect((await commit(conflictId)).status).toBe(400);

    // 项目库变更：预览映射失效，不写入。
    const libraryPreview = await preview({ date: '2027-01-04', op: 'remove', project: '游泳' });
    const libraryId = (libraryPreview.body as { preview_id: string }).preview_id;
    await stored.updateSettings('settings-2');
    const libraryConflict = await commit(libraryId);
    expect(libraryConflict.status).toBe(409);
    expect(libraryConflict.body).toMatchObject({ code: 'CONFLICT' });
    expect(await dayView('2027-01-04')).toEqual({ projects: ['游泳'], completed: true, effort: 'normal' });

    // 过期预览不能提交，并清理预览。
    const expiring = await preview({ date: '2027-01-04', op: 'remove', project: '游泳' });
    const expiringId = (expiring.body as { preview_id: string }).preview_id;
    const decision = await api.miniToolWriteDecision(subject);
    expect(decision.status).toBe('ok');
    const expired = await api.commitMiniToolDay((decision as { auth: import('./_bonfitWriteGrant.js').MiniToolWriteAuth }).auth, expiringId, Date.now() + 600_001);
    expect(expired.status).toBe(400);
    expect(expired.body).toMatchObject({ code: 'EXPIRED' });
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${expiringId}`)).toBeNull();
    expect(await dayView('2027-01-04')).toEqual({ projects: ['游泳'], completed: true, effort: 'normal' });

    // 跨工具提交同账号预览：主体不符不消费、不写入。
    await bind(uinA, '2022');
    const id202 = await bindingId(`mt:2022:${uinA}`);
    expect((await grant(id202)).status).toBe(200);
    const own = await preview({ date: '2027-01-04', op: 'remove', project: '游泳' });
    const ownId = (own.body as { preview_id: string }).preview_id;
    const cross = await send(uinA, '2022', 'commit-bonfit-day', { preview_id: ownId });
    expect(cross.status).toBe(400);
    expect(cross.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${ownId}`)).not.toBeNull();
    expect((await cancel(ownId)).body).toEqual({ cancelled: true });

    // 解绑后旧预览不能提交。
    const unbindPreview = await preview({ date: '2027-01-04', op: 'remove', project: '游泳' });
    const unbindId = (unbindPreview.body as { preview_id: string }).preview_id;
    expect(await api.revokeAccountBinding(a.user.accountId, id)).toBe('revoked');
    const unbound = await commit(unbindId);
    expect(unbound.status).toBe(403);
    expect(unbound.body).toMatchObject({ code: 'UNBOUND' });
    expect(await stored.readEntry('training:2027-01-04')).toMatchObject({ revision: 'rev-2027-01-04', training: { projects: ['游泳'] } });
  });

  it('全站绑定无编辑资格：申请被拒、误授/白名单保持只读、可清理旧授权，原 BonFit 授权仍保存一次', async () => {
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    const { api, a, send, bind, bindingId, grant, revokeGrant } = await setup(key);
    const stored = await writeTraining(a.user.accountId);
    await client.batch([
      'CREATE TABLE eligibility_audit (key TEXT NOT NULL)',
      ...['INSERT', 'UPDATE', 'DELETE'].map(verb => {
        const row = verb === 'DELETE' ? 'OLD' : 'NEW';
        return `CREATE TRIGGER eligibility_audit_${verb.toLowerCase()} AFTER ${verb} ON storage_hash
          WHEN ${row}.field = 'training:2027-01-03'
          BEGIN INSERT INTO eligibility_audit(key) VALUES (${row}.key); END`;
      }),
    ], 'write');
    const auditCounts = async () => {
      const rows = (await client.execute('SELECT key, COUNT(*) AS n FROM eligibility_audit GROUP BY key')).rows;
      return {
        day: Number(rows.find(row => String(row.key).endsWith(':bonlife:entries:v1:2027'))?.n || 0),
        mirror: Number(rows.find(row => String(row.key).endsWith(':bonlife:training-entries:v1'))?.n || 0),
      };
    };
    const siteSubject = `mt:201:${uinA}`;
    const siteBindingId = '33333333-3333-4333-8333-333333333333';
    const siteBinding = {
      bindingId: siteBindingId, bonAccountId: a.user.accountId, status: 'active' as const,
      boundAt: '2026-12-21T00:00:00.000Z', revokedAt: null, tool: 'bonlife' as const,
      modules: [...api.SITE_SCOPE.modules], writeModules: [...api.SITE_SCOPE.writeModules],
      authVersion: 1, accountLabel: 's***a',
    };
    const oldSiteSubject = `mt:203:${uinA}`;
    const oldSiteBindingId = '44444444-4444-4444-8444-444444444444';
    const oldSiteBinding = {
      ...siteBinding, bindingId: oldSiteBindingId,
      modules: ['log', 'fit', 'well', 'done', 'orche', 'bills', 'clothes', 'cv'],
    };
    await api.kv.set(api.wxBindKey(siteSubject), siteBinding);
    await api.kv.set(api.wxBindKey(oldSiteSubject), oldSiteBinding);
    await api.kv.hset(api.accountBindKey(a.user.accountId), {
      [siteSubject]: siteBindingId, [oldSiteSubject]: oldSiteBindingId,
    });

    // 新旧全站绑定直接申请编辑授权均被拒，且不生成授权记录。
    const rejectedGrant = await grant(siteBindingId);
    expect(rejectedGrant.status).not.toBe(200);
    expect(await api.kv.get(api.writeGrantKey(siteSubject))).toBeNull();
    const rejectedOldGrant = await grant(oldSiteBindingId);
    expect(rejectedOldGrant.status).not.toBe(200);
    expect(await api.kv.get(api.writeGrantKey(oldSiteSubject))).toBeNull();

    // 已有误授记录 + 环境白名单：状态、预览和旧预览提交都保持只读、零写入。
    const oldPreview = await api.previewMiniToolDay(
      { subject: siteSubject, binding: siteBinding, grantVersion: 'v1' },
      { date: '2027-01-03', op: 'add', project: '游泳' }, Date.now(),
    );
    expect(oldPreview.status).toBe(200);
    const oldPreviewId = (oldPreview.body as { preview_id: string }).preview_id;
    await api.kv.set(api.writeGrantKey(siteSubject), {
      subject: siteSubject, bindingId: siteBindingId, accountId: a.user.accountId,
      scope: 'day-edit-v1', version: 'v1', grantedAt: '2026-12-21T00:00:00.000Z', revokedAt: null,
    });
    vi.stubEnv('BONFIT_MINITOOL_WRITE_SUBJECTS', siteSubject);
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: false });
    const deniedPreview = await send(uinA, '201', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '跑步' });
    expect(deniedPreview.status).toBe(403);
    expect(deniedPreview.body).toMatchObject({ code: 'READ_ONLY' });
    const deniedCommit = await send(uinA, '201', 'commit-bonfit-day', { preview_id: oldPreviewId });
    expect(deniedCommit.status).toBe(403);
    expect(deniedCommit.body).toMatchObject({ code: 'READ_ONLY' });
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ revision: 'rev-2027-01-03', training: { projects: ['徒步'] } });
    expect(await stored.readRaw(`bonfit:minitool-preview:v1:${oldPreviewId}`)).not.toBeNull();
    expect(await auditCounts()).toEqual({ day: 0, mirror: 0 });
    const listed = await call(api.bind, request('GET', undefined, { cookie: a.cookie }, { write: '1' }));
    const siteRow = (listed.body as { bindings: Array<{ bindingId: string; writeGrant: Record<string, unknown> }> }).bindings.find(row => row.bindingId === siteBindingId);
    expect(siteRow?.writeGrant).toMatchObject({ applicable: false, authorized: false });

    // 清理旧授权仍可用，清理后即使环境白名单仍在也保持只读。
    const cleaned = await revokeGrant(siteBindingId);
    expect(cleaned.status).toBe(200);
    expect(cleaned.body).toEqual({ revoked: true });
    expect(await api.kv.get<Record<string, unknown>>(api.writeGrantKey(siteSubject))).toMatchObject({ revokedAt: expect.any(String) });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: false });
    vi.stubEnv('BONFIT_MINITOOL_WRITE_SUBJECTS', '');

    // 原 BonFit 绑定单独授权后仍可确认保存一次。
    await bind(uinA, '202');
    const legacyId = await bindingId(`mt:202:${uinA}`);
    expect((await grant(legacyId)).status).toBe(200);
    expect((await send(uinA, '202', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/), writable: true });
    const legacyPreview = await send(uinA, '202', 'preview-bonfit-day', { date: '2027-01-03', op: 'add', project: '游泳' });
    expect(legacyPreview.status).toBe(200);
    const legacyPreviewId = (legacyPreview.body as { preview_id: string }).preview_id;
    const legacyCommit = await send(uinA, '202', 'commit-bonfit-day', { preview_id: legacyPreviewId });
    expect(legacyCommit.status).toBe(200);
    expect(legacyCommit.body).toEqual({ committed: true, day: { date: '2027-01-03', projects: ['徒步', '游泳'], completed: true, rest: false } });
    expect((await send(uinA, '202', 'commit-bonfit-day', { preview_id: legacyPreviewId })).status).toBe(400);
    expect(await stored.readEntry('training:2027-01-03')).toMatchObject({ training: { projects: ['徒步', '游泳'] } });
    expect(await auditCounts()).toEqual({ day: 1, mirror: 1 });
  });
  it('C10 atomic create, dropped reply and authoritative result; legacy cannot consume new preview',async()=>{
    const signingKey='bfmt1_'+randomBytes(32).toString('hex');
    const {api,a,send,bind,bindingId,grant}=await setup(signingKey);
    await bind(uinA,'201');const fixtureData=await writeTraining(a.user.accountId);const initial=await fixtureData.readEntry('training:2027-01-03') as any;await grant(await bindingId(`mt:201:${uinA}`));
    await client.execute('CREATE TABLE c10_audit(kind TEXT)');
    for(const verb of ['INSERT','UPDATE'])await client.execute(`CREATE TRIGGER c10_${verb} AFTER ${verb} ON storage_hash WHEN NEW.field='training:2027-01-03' BEGIN INSERT INTO c10_audit VALUES (CASE WHEN NEW.key LIKE '%training-entries:v1' THEN 'mirror' ELSE 'master' END); END`);
    const old=await send(uinA,'201','preview-bonfit-day',{date:'2027-01-03',op:'add',project:'游泳'});
    expect((old.body as any).result_ref).toBeUndefined();
    const fresh=await send(uinA,'201','preview-bonfit-day',{date:'2027-01-03',op:'add',project:'游泳',result_capability:'c10-r1'});
    expect(fresh.status).toBe(200);const body=fresh.body as any;expect(/^rr_[a-f0-9]{32}$/.test(body.result_ref)).toBe(true);
    const refModule=await import('./_bonfitResultRef.js');expect(refModule.isPreviewId(body.preview_id)).toBe(true);expect(refModule.isPreviewId(body.result_ref)).toBe(false);
    expect((await send(uinA,'201','query-result',{result_ref:body.result_ref})).body).toMatchObject({status:'pending',committed:false});
    const sourcePrefix=`account:${a.user.accountId}:`;
    expect(await api.kv.eval(api.COMMIT_MINITOOL_DAY,[sourcePrefix+'bonfit:minitool-preview:v1:'+body.preview_id],[])).toEqual([-1,'']);
    let droppedReply=false,httpCommits=0;
    const server=createServer(async(req,res)=>{
      let raw='';for await(const chunk of req)raw+=chunk;httpCommits++;
      const out=Object.assign(res,{status(code:number){res.statusCode=code;return out},json(payload:any){
        if(payload.committed===true){droppedReply=true;req.socket.destroy()}else res.end(JSON.stringify(payload));return out;
      }});
      await api.agent(Object.assign(req,{body:raw,query:{}}) as any,out as any);
    });server.listen(0,'127.0.0.1');await once(server,'listening');
    const port=(server.address() as any).port,raw=JSON.stringify({action:'commit-bonfit-day',appuin:'201',preview_id:body.preview_id});
    const signature=api.signBonfitIdentity(signingKey,uinA,raw,Math.floor(Date.now()/1000))!;
    try{await expect(fetch('http://127.0.0.1:'+port,{method:'POST',body:raw,headers:{'content-type':'application/json','x-bonfit-identity':signature},signal:AbortSignal.timeout(3000)})).rejects.toThrow()}
    finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
    expect(droppedReply).toBe(true);expect(httpCommits).toBe(1);
    // Caller discards the commit response and relies only on a subsequent read.
    const result=await send(uinA,'201','query-result',{result_ref:body.result_ref});expect(result.body).toMatchObject({status:'saved',committed:true,cacheScope:body.cacheScope});
    expect((await send(uinA,'201','commit-bonfit-day',{preview_id:body.preview_id})).status).not.toBe(200);
    const entries=await client.execute("SELECT value FROM storage_hash WHERE field='training:2027-01-03' AND key LIKE '%entries:v1%'");
    const saved=entries.rows.map(r=>JSON.parse(String(r.value)));expect(saved).toHaveLength(2);expect(saved[0]).toEqual(saved[1]);
    expect(saved[0].training.projects).toEqual(['徒步','游泳']);
    const prefix=`account:${a.user.accountId}:`;
    expect(await api.kv.eval(api.COMMIT_MINITOOL_DAY,[prefix+'bonfit:minitool-preview:v1:'+body.preview_id],[])).toEqual([-1,'']);
    expect((await send(uinA,'201','commit-bonfit-day',{preview_id:body.result_ref})).status).not.toBe(200);
    expect((await send(uinA,'201','query-result',{result_ref:body.preview_id})).status).not.toBe(200);
    expect((await client.execute('SELECT kind,COUNT(*) AS n FROM c10_audit GROUP BY kind ORDER BY kind')).rows.map(x=>[x.kind,Number(x.n)])).toEqual([['master',1],['mirror',1]]);
    const ledger=await api.kv.get<any>(sourcePrefix+'bonfit:result:'+body.result_ref);expect(ledger.revision).toBe(saved[0].revision);
    console.log('C10_REAL_SQL',JSON.stringify({beforeRevision:initial.revision,afterRevision:saved[0].revision,beforeProjects:initial.training.projects,afterProjects:saved[0].training.projects,ledgerStatus:ledger.status,ledgerMatchesMasterRevision:true,httpCommits,droppedReply,masterWrites:1,mirrorWrites:1,case:'dropped-reply',atomicCreate:true,masterMirrorMatch:true,result:'saved',committed:true,duplicateWrite:false}));
  });
  it('C10 creation and commit faults roll back the complete SQL transaction',async()=>{
    const {api,a,send,bind,bindingId,grant}=await setup('bfmt1_'+randomBytes(32).toString('hex'));
    await bind(uinA,'201');const data=await writeTraining(a.user.accountId);await grant(await bindingId(`mt:201:${uinA}`));
    await client.execute("CREATE TRIGGER fail_create BEFORE INSERT ON storage_keys WHEN NEW.key LIKE '%bonfit:result:%' BEGIN SELECT RAISE(ABORT,'injected'); END");
    const params={date:'2027-01-03',op:'add',project:'游泳',result_capability:'c10-r1'};
    expect((await send(uinA,'201','preview-bonfit-day',params)).status).toBe(503);
    expect((await client.execute("SELECT key FROM storage_keys WHERE key LIKE '%minitool-preview%' OR key LIKE '%bonfit:result:%'")).rows).toHaveLength(0);
    await client.execute('DROP TRIGGER fail_create');
    const fresh=(await send(uinA,'201','preview-bonfit-day',params)).body as any;
    const before=await data.readEntry('training:2027-01-03');
    await client.execute("CREATE TRIGGER fail_result BEFORE UPDATE ON storage_keys WHEN NEW.key LIKE '%bonfit:result:%' BEGIN SELECT RAISE(ABORT,'injected'); END");
    expect((await send(uinA,'201','commit-bonfit-day',{preview_id:fresh.preview_id})).status).toBe(503);
    expect(await data.readEntry('training:2027-01-03')).toEqual(before);
    expect((await client.execute("SELECT key FROM storage_hash WHERE key LIKE '%training-entries:v1'")).rows).toHaveLength(0);
    await client.execute('DROP TRIGGER fail_result');
    expect((await send(uinA,'201','query-result',{result_ref:fresh.result_ref})).body).toMatchObject({status:'pending',committed:false});
    expect((await client.execute("SELECT key FROM storage_keys WHERE key LIKE '%minitool-preview%'")).rows).toHaveLength(1);
    console.log('C10_REAL_SQL',JSON.stringify({beforeRevision:(before as any).revision,afterRevision:(await data.readEntry('training:2027-01-03') as any).revision,case:'injected-rollback',previewAndInitialRolledBack:true,masterMirrorAndConsumptionRolledBack:true,result:'pending'}));
  });
  it.each([false,true])('C10 query crossing expiry waits for in-transaction commit/rollback=%s',async(rollback)=>{
    const {api,a,send,bind,bindingId,grant}=await setup('bfmt1_'+randomBytes(32).toString('hex'));
    await bind(uinA,'201');const data=await writeTraining(a.user.accountId);await grant(await bindingId(`mt:201:${uinA}`));
    const fresh=(await send(uinA,'201','preview-bonfit-day',{date:'2027-01-03',op:'add',project:'游泳',result_capability:'c10-r1'})).body as any;
    const prefix=`account:${a.user.accountId}:`,pk=prefix+'bonfit:minitool-preview:v1:'+fresh.preview_id,rk=prefix+'bonfit:result:'+fresh.result_ref;
    const pr=await api.kv.get<any>(pk),rr=await api.kv.get<any>(rk);pr.expiresAt=rr.expiresAt=Date.now()+100;
    await api.kv.set(pk,pr);await api.kv.set(rk,rr);
    const {StorageTransaction}=await import('./_tursoTransaction.js');const original=StorageTransaction.prototype.hset;
    let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),arrived=new Promise<void>(r=>entered=r);let held=false;
    const spy=vi.spyOn(StorageTransaction.prototype,'hset').mockImplementation(async function(key,values){
      const result=await original.call(this,key,values);
      if(!held&&key.includes('entries:v1:2027')){held=true;entered();await gate;if(rollback)throw Error('injected rollback')}
      return result;
    });
    const saving=send(uinA,'201','commit-bonfit-day',{preview_id:fresh.preview_id});await arrived;
    await new Promise(r=>setTimeout(r,120));let answered=false;
    const secondary=createClient({url:testDbURL});await secondary.execute('PRAGMA busy_timeout=20');
    const {createTursoKv}=await import('./_tursoKv.js');const primaryQuery=createTursoKv(secondary);
    const {C10_RESULT}=await import('./_bonfitResultScripts.js');let secondaryEarly:string|undefined;
    const separate=primaryQuery.eval(C10_RESULT,[rk,api.wxBindKey(`mt:201:${uinA}`)],[`mt:201:${uinA}`,a.user.accountId,pr.bindingId,prefix+'bonfit:minitool-preview:v1:']).then((raw:any)=>{secondaryEarly=typeof raw==='string'?JSON.parse(raw).status:raw?.status;return secondaryEarly}).catch(()=>{secondaryEarly='blocked';return 'blocked'});
    const checking=send(uinA,'201','query-result',{result_ref:fresh.result_ref}).then(x=>{answered=true;return x});
    await new Promise(r=>setTimeout(r,20));expect(answered).toBe(false);expect(secondaryEarly).not.toBe('not_saved');release();await saving;const checked=await checking;await separate;secondary.close();spy.mockRestore();
    expect(checked.body).toMatchObject({status:rollback?'not_saved':'saved',committed:!rollback});
    const entry=await data.readEntry('training:2027-01-03') as any;expect(entry.training.projects).toEqual(rollback?['徒步']:['徒步','游泳']);
    console.log('C10_REAL_SQL',JSON.stringify({case:'cross-expiry',beforeRevision:'rev-2027-01-03',afterRevision:entry.revision,secondaryOutcome:secondaryEarly,rollback,answeredBeforeRelease:false,status:rollback?'not_saved':'saved',committed:!rollback}));
  });

  it('C10 undelivered expiry resolves not_saved and rejects late commit without calendar writes',async()=>{
    const {api,a,send,bind,bindingId,grant}=await setup('bfmt1_'+randomBytes(32).toString('hex'));
    await bind(uinA,'201');const data=await writeTraining(a.user.accountId);await grant(await bindingId(`mt:201:${uinA}`));
    const fresh=(await send(uinA,'201','preview-bonfit-day',{date:'2027-01-03',op:'add',project:'游泳',result_capability:'c10-r1'})).body as any;
    const prefix=`account:${a.user.accountId}:`,pk=prefix+'bonfit:minitool-preview:v1:'+fresh.preview_id,rk=prefix+'bonfit:result:'+fresh.result_ref;
    expect((await send(uinA,'201','query-result',{result_ref:fresh.result_ref})).body).toMatchObject({status:'pending'});
    const record=await api.kv.get<any>(rk);record.expiresAt=Date.now()-1;await api.kv.set(rk,record);
    expect((await send(uinA,'201','query-result',{result_ref:fresh.result_ref})).body).toMatchObject({status:'not_saved',committed:false});
    expect((await send(uinA,'201','commit-bonfit-day',{preview_id:fresh.preview_id})).status).not.toBe(200);
    expect(await api.kv.get(pk)).toBeNull();expect((await data.readEntry('training:2027-01-03') as any).revision).toBe('rev-2027-01-03');
    expect((await client.execute("SELECT key FROM storage_hash WHERE key LIKE '%training-entries:v1'")).rows).toHaveLength(0);
    console.log('C10_REAL_SQL',JSON.stringify({case:'undelivered-expired',status:'not_saved',committed:false,masterWrites:0,mirrorWrites:0,lateCommitRejected:true,beforeRevision:'rev-2027-01-03',afterRevision:'rev-2027-01-03'}));
  });

});
