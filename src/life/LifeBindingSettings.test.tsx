import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import LifeCalendar from './LifeCalendar';

vi.mock('../components/InstallApp', () => ({ default: () => null }));

afterEach(() => { vi.unstubAllGlobals(); });

it.each(['training', 'body'])('BonFit %s 只在设置中显示微信授权', kind => {
  vi.stubGlobal('location', new URL('https://fit.bonbills.cn/?kind=' + kind));
  const html = renderToStaticMarkup(<LifeCalendar app="fit" owner="test" onExpired={() => {}} />);
  expect(html).toMatch(/<header[^>]*>.*aria-controls="life-binding-settings".*设置.*<\/header>/);
  expect(html).not.toContain('生成绑定码');
  expect(html).not.toContain('已授权的微信绑定');
});

it('保留 BonLog 的绑定入口', () => {
  vi.stubGlobal('location', new URL('https://log.bonbills.cn/?kind=training'));
  const html = renderToStaticMarkup(<LifeCalendar app="log" owner="test" onExpired={() => {}} />);
  expect(html).toContain('生成绑定码');
  expect(html).not.toContain('life-binding-settings');
});
