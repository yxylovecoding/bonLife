import { expect, it, vi } from 'vitest';
import type { TickTickApi } from './_ticktickTrips';
import { readTickTickLocationTags } from './_ticktickLocationTags';

const api = (value: unknown) => ({ listTags: vi.fn(async () => value) }) as unknown as TickTickApi;

it('日子目录按真实层级读取五种场景与任意城市，排除旧地点目录', async () => {
  const members = ['旅', '居', '寄', '广州', '常州', '北京', '休', '班', '新城市'];
  expect(await readTickTickLocationTags(api([
    { name: '日子' }, ...members.map(name => ({ name, parent: '日子' })),
    { name: '地点' }, { name: '旧城市', parent: '地点' }, { name: 'routine' },
  ]))).toEqual(members);
  expect(await readTickTickLocationTags(api([
    { name: 'DAYS', label: ' 日子 ' }, { name: '常州', parent: 'days' },
  ]))).toEqual(['常州']);
});

it('读取日子的全部后代，仅返回规范 name，排除父标签与其他目录', async () => {
  const tags = [
    { name: '北京', label: '北京', parent: '日子' },
    { name: '日子', label: '日子', parent: '' },
    { name: '居', parent: '日子' },
    { name: '广州', parent: '日子' },
    { name: '寄', parent: '日子' },
    { name: '旅', parent: '日子' },
    { name: 'worksite', label: '北京', parent: '居' },
    { name: 'desk', parent: 'worksite' },
    { name: 'routine', parent: '' },
  ];
  const source = structuredClone(tags), client = api(tags);
  expect(await readTickTickLocationTags(client)).toEqual(['北京', '居', '广州', '寄', '旅', 'worksite', 'desk']);
  expect(tags).toEqual(source);
  expect(client.listTags).toHaveBeenCalledOnce();
});

it('label 也可用于识别日子根，子标签名称按 NFKC、空白与大小写规范化', async () => {
  expect(await readTickTickLocationTags(api([
    { name: ' PLACES ', label: ' 日子 ', parent: null },
    { name: 'ＢＥＩＪＩＮＧ', label: '北京', parent: 'places' },
  ]))).toEqual(['beijing']);
});

it('缺少日子根或目录为空返回空数组，区别于不支持标签的旧适配器', async () => {
  expect(await readTickTickLocationTags(api([]))).toEqual([]);
  expect(await readTickTickLocationTags(api([{ name: '地点' }, { name: '北京', parent: '地点' }]))).toEqual([]);
  expect(await readTickTickLocationTags(api([{ name: 'routine' }, { name: '北京', parent: 'routine' }]))).toEqual([]);
  expect(await readTickTickLocationTags({} as TickTickApi)).toBeUndefined();
});

it.each([
  null, {}, { result: [] }, [null], [1], [[]], [{}], [{ name: '' }], [{ name: '  ' }],
  [{ name: '地点', parent: 1 }], [{ name: '地点', label: {} }],
  [{ name: '地点' }, { name: '北京', parent: 'missing' }],
  [{ name: '地点' }, { name: '北京', parent: '地点' }, { name: ' 北京 ', parent: '地点' }],
  [{ name: '日子' }, { name: 'days', label: '日子' }],
  [{ name: '地点', parent: '地点' }],
  [{ name: '地点' }, { name: 'a', parent: 'b' }, { name: 'b', parent: 'a' }],
])('目录无效、存在歧义或父关系不完整时拒绝：%j', async value => {
  await expect(readTickTickLocationTags(api(value))).rejects.toThrow('地点标签读取失败');
});

it('读取失败不被当成空目录，异常不泄露上游信息', async () => {
  const client = { listTags: vi.fn(async () => { throw new Error('PRIVATE token or provider response'); }) } as unknown as TickTickApi;
  await expect(readTickTickLocationTags(client)).rejects.toEqual(new Error('地点标签读取失败'));
});

it('通过实例调用，保留读取方法所需的 this', async () => {
  const client = { value: [{ name: '日子' }, { name: '居', parent: '日子' }],
    async listTags() { return this.value; } };
  expect(await readTickTickLocationTags(client as unknown as TickTickApi)).toEqual(['居']);
});

it('多层目录使用迭代遍历，不依赖递归调用栈', async () => {
  const tags = [{ name: '日子', parent: '' }, ...Array.from({ length: 3000 }, (_, index) =>
    ({ name: `tag-${index}`, parent: index ? `tag-${index - 1}` : '日子' }))];
  const result = await readTickTickLocationTags(api(tags));
  expect(result).toHaveLength(3000);
  expect(result?.at(-1)).toBe('tag-2999');
});
