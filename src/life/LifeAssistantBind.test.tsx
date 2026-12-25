import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import LifeAssistantBind, {
  bindingObjectLabel, bindingScopeLabel, bindCodeMinutes, bindCodeStatus,
  requestBindCode, requestBindings, requestSiteBindCode, revokeBinding, setBindingWrite,
} from './LifeAssistantBind';

describe('BonFit 网页绑定码', () => {
  it('只提示在独立小工具里绑定', () => {
    const html = renderToStaticMarkup(<LifeAssistantBind />);
    expect(html).toContain('生成绑定码');
    expect(html).toContain('生成 BonLife 全站绑定码');
    expect(html).toContain('10 分钟内有效的一次性绑定码');
    expect(html).toContain('微信 BonFit 小工具')
    expect(html).not.toContain('小助理');
    expect(html).not.toContain('<code>');
  });

  it('全站选项单独签发全站码，不与旧只读码混用', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      code: 'ef'.repeat(16), expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof import('../utils/authClient').accountFetch;
    const issued = await requestSiteBindCode(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'issue-site' }),
    }));
    expect(issued.code).toBe('ef'.repeat(16));
    const status = bindCodeStatus(issued.code, issued.expiresAt, Date.now(), true);
    expect(status).toContain('BonLife 小工具');
    expect(status).toContain('全站码用于连接 BonLife 各模块');
  });

  it('签发请求只带 action，并把 10 分钟绑定码交给页面', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      code: 'ab'.repeat(16), expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof import('../utils/authClient').accountFetch;
    const issued = await requestBindCode(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'issue-minitool' }),
    }));
    expect(issued.code).toBe('ab'.repeat(16));
    expect(bindCodeMinutes(issued.expiresAt, Date.now())).toBe(10);
    const status = bindCodeStatus(issued.code, issued.expiresAt);
    expect(status).toContain('10 分钟内有效，只能使用一次');
    expect(status).toContain('连接账号');
    expect(status).toContain('请勿把码发到聊天里');
    expect(renderToStaticMarkup(<LifeAssistantBind />)).not.toContain(issued.code);
  });

  it('错误响应里的绑定码不会显示出来', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: `失败 ${'cd'.repeat(16)}` }), { status: 400 })) as unknown as typeof import('../utils/authClient').accountFetch;
    await expect(requestBindCode(fetchImpl)).rejects.toThrow('绑定码暂时发不出来，请重试');
  });

  it('读取绑定列表并区分全站与旧版授权对象和范围', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      bindings: [
        {
          bindingId: '11111111-1111-1111-1111-111111111111', boundAt: '2026-12-21T16:00:00.000Z', status: 'active',
          tool: 'bonlife', accountLabel: 'v***1', modules: ['fit', 'done', 'orche'], writeModules: ['done', 'orche'],
        },
        { bindingId: '22222222-2222-2222-2222-222222222222', boundAt: '2026-12-20T16:00:00.000Z', status: 'revoked' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof import('../utils/authClient').accountFetch;
    const rows = await requestBindings(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({ method: 'GET' }));
    expect(rows).toHaveLength(2);
    expect(bindingObjectLabel(rows[0])).toBe('BonLife 小工具（v***1）');
    expect(bindingScopeLabel(rows[0])).toContain('BonFit、DoneList、Orche');
    expect(bindingScopeLabel(rows[0])).toContain('可写：DoneList、Orche');
    expect(bindingObjectLabel(rows[1])).toBe('旧版 BonFit 小工具');
    expect(bindingScopeLabel(rows[1])).toBe('仅运动记录只读');
  });

  it('撤销只提交选中绑定编号，失败时不伪造成功', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ revoked: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof import('../utils/authClient').accountFetch;
    await revokeBinding('11111111-1111-1111-1111-111111111111', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'revoke', bindingId: '11111111-1111-1111-1111-111111111111' }),
    }));
    const failed = vi.fn(async () => new Response(JSON.stringify({ error: '绑定不存在' }), { status: 404 })) as unknown as typeof import('../utils/authClient').accountFetch;
    await expect(revokeBinding('missing', failed)).rejects.toThrow('绑定不存在');
  });

  it('静态渲染包含绑定列表入口和刷新按钮', () => {
    const html = renderToStaticMarkup(<LifeAssistantBind />);
    expect(html).toContain('已授权的微信绑定');
    expect(html).toContain('刷新绑定列表');
  });
});

it('网页编辑授权只针对选中绑定，服务失败不伪造成功', async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ granted: true }), {status:200})) as unknown as typeof import('../utils/authClient').accountFetch;
  await setBindingWrite('selected-binding', true, fetchImpl);
  expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({body:JSON.stringify({action:'grant-write',bindingId:'selected-binding'})}));
  const failed = vi.fn(async () => new Response('{}', {status:403})) as unknown as typeof import('../utils/authClient').accountFetch;
  await expect(setBindingWrite('selected-binding', true, failed)).rejects.toThrow('编辑权限没有更新');
});

it('网页读取服务端编辑状态，显示每次仍需确认', async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({bindings:[{bindingId:'selected-binding',boundAt:'2026-12-25',status:'active',writeGrant:{applicable:true,authorized:true}}]}), {status:200})) as unknown as typeof import('../utils/authClient').accountFetch;
  const rows=await requestBindings(fetchImpl,true);
  expect(fetchImpl).toHaveBeenCalledWith('/api/bonfit-bind?write=1',expect.objectContaining({method:'GET'}));
  expect(bindingScopeLabel(rows[0])).toBe('运动记录可编辑，每次保存前需确认');
});
