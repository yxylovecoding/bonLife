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
let client: Client;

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
  client = createClient({ url: 'file::memory:' });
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
  client.close();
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

    expect((await send(uinA, '201', 'connection-status')).body).toEqual({ connected: true, canBind: false });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, writable: false });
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

    expect((await send(uinA, '201', 'connection-status')).body).toEqual({ connected: true, canBind: false });
    expect((await send(uinA, '201', 'connection-status', { capability: 'day-edit-v1' })).body)
      .toEqual({ connected: true, canBind: false, writable: true });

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
      .toEqual({ connected: true, canBind: false, writable: false });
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
      .toEqual({ connected: true, canBind: false, writable: false });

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
});
