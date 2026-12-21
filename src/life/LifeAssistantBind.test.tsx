import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import LifeAssistantBind, { bindCodeMinutes, bindCodeStatus, listWriteBindings, requestBindCode, requestSiteBindCode, setWriteGrant } from './LifeAssistantBind';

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

  it('网页授权开关读取绑定并单独开通或撤销运动日编辑', async () => {
    const listFetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      bindings: [{ bindingId: 'b1', boundAt: '2026-12-21T00:00:00.000Z', status: 'active',
        writeGrant: { applicable: true, authorized: false, scope: 'day-edit-v1' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof import('../utils/authClient').accountFetch;
    const rows = await listWriteBindings(listFetch);
    expect(listFetch).toHaveBeenCalledWith('/api/bonfit-bind?write=1', expect.objectContaining({ method: 'GET' }));
    expect(rows[0].writeGrant).toMatchObject({ applicable: true, authorized: false, scope: 'day-edit-v1' });
    const grantFetch = vi.fn(async () => new Response(JSON.stringify({ granted: true }), { status: 200 })) as unknown as typeof import('../utils/authClient').accountFetch;
    await setWriteGrant('b1', true, grantFetch);
    expect(grantFetch).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'grant-write', bindingId: 'b1' }),
    }));
    const revokeFetch = vi.fn(async () => new Response(JSON.stringify({ revoked: true }), { status: 200 })) as unknown as typeof import('../utils/authClient').accountFetch;
    await setWriteGrant('b1', false, revokeFetch);
    expect(revokeFetch).toHaveBeenCalledWith('/api/bonfit-bind', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action: 'revoke-write', bindingId: 'b1' }),
    }));
    const failed = vi.fn(async () => new Response(JSON.stringify({ error: `失败 ${'cd'.repeat(16)}` }), { status: 403 })) as unknown as typeof import('../utils/authClient').accountFetch;
    await expect(setWriteGrant('b1', true, failed)).rejects.toThrow('授权状态暂时改不了，请稍后重试');
  });
});
