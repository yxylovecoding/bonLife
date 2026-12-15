import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import LifeAssistantBind, { bindCodeMinutes, bindCodeStatus, requestBindCode } from './LifeAssistantBind';

describe('BonFit 网页绑定码', () => {
  it('只提示在独立小工具里绑定', () => {
    const html = renderToStaticMarkup(<LifeAssistantBind />);
    expect(html).toContain('生成绑定码');
    expect(html).toContain('10 分钟内有效的一次性绑定码');
    expect(html).toContain('微信 BonFit 小工具')
    expect(html).not.toContain('小助理');
    expect(html).not.toContain('<code>');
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
});
