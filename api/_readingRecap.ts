import { kv } from './_accountKv.js';
import { getShanghaiDate } from './_monthlyBackup.js';
import { notionFetch } from './_notionApi.js';
import { notionCredentials } from './_notionConnection.js';
import {
  decryptTickTickToken, TickTickOpenApiClient, TICKTICK_CONNECTION_KEY,
  type TickTickConnection, type TickTickTask,
} from './_ticktickTrips.js';

const categories = [
  { title: '书', types: ['📖书', '📖漫画'], unit: '本' },
  { title: '影', types: ['🎬电影'], unit: '部' },
  { title: '剧', types: ['📺剧', '📺动画', '📺综艺'], unit: '部' },
];
const monthKey = (month: string) => `notion:reading-recap:v1:${month}`;
const previousMonth = (date: string) => {
  const [year, month] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
};
const localTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });

type RichText = { plain_text: string }[];
interface NotionRow {
  id: string;
  object: 'page';
  archived?: boolean;
  in_trash?: boolean;
  properties: {
    Name: { title: RichText };
    Type: { select: { name: string } | null };
    Completed: { date: { start: string } | null };
    Score: { select: { name: string } | null };
    评论: { rich_text: RichText };
  };
}
interface Receipt {
  text: string;
  summary: string;
  projectId: string;
  reminder: string;
  isAllDay?: boolean;
  taskId?: string;
  confirmed?: boolean;
}
const plainText = (values: RichText) => values.map(value => value.plain_text).join('');

async function forEachNotionPage<T>(
  path: string, token: string, params: object, signal: AbortSignal, collect: (results: T[]) => void,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    let response;
    for (let attempt = 0; ; attempt++) {
      const result = await notionFetch(path, token, {
        method: 'POST',
        headers: { 'Notion-Version': '2025-09-03' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
        body: JSON.stringify({ ...params, page_size: 100, start_cursor: cursor }),
      }).catch(() => null);
      if (result?.ok) { response = result.json; break; }
      const status = result?.status ?? 0;
      if (signal.aborted || attempt === 1 || (status > 0 && status !== 429 && status < 500))
        throw new Error('notion-unavailable');
      await new Promise(resolve => setTimeout(resolve, 1_200));
    }
    if (!Array.isArray(response?.results) || typeof response.has_more !== 'boolean')
      throw new Error('notion-invalid-response');
    collect(response.results);
    if (!response.has_more) return;
    cursor = response.next_cursor;
    if (!cursor || seen.has(cursor)) throw new Error('notion-invalid-cursor');
    seen.add(cursor);
  } while (true);
}

async function loadCompleted(token: string, month: string, nextMonth: string) {
  const signal = AbortSignal.timeout(35_000);
  const exactSources: string[] = [];
  await forEachNotionPage<{ id: string; title: RichText }>(
    '/v1/search', token, { query: 'Reading List', filter: { property: 'object', value: 'data_source' } },
    signal, results => {
      for (const source of results) {
        if (plainText(source.title ?? []).trim() === 'Reading List') exactSources.push(source.id);
      }
    },
  );
  if (exactSources.length !== 1 || !/^[0-9a-f-]{36}$/i.test(exactSources[0]))
    throw new Error('notion-source-unconfirmed');
  const rows = new Map<string, NotionRow>();
  await forEachNotionPage<NotionRow>(`/v1/data_sources/${exactSources[0]}/query`, token, {
    filter: { and: [
      { property: 'Completed', date: { on_or_after: `${month}-01T00:00:00+08:00` } },
      { property: 'Completed', date: { before: `${nextMonth}-01T00:00:00+08:00` } },
    ] },
  }, signal, results => {
    for (const row of results) {
      if (row.object !== 'page' || row.archived || row.in_trash) continue;
      if (!row.id || !row.properties?.Completed || !row.properties?.Name || !row.properties?.Type
          || !row.properties?.Score || !row.properties?.评论) throw new Error('notion-schema-changed');
      rows.set(row.id, row);
    }
  });
  return [...rows.values()];
}

export function formatReadingRecap(month: string, rows: NotionRow[]) {
  const works = rows.flatMap(({ properties }) => {
    const completed = properties.Completed.date?.start;
    if (!completed) return [];
    const time = completed.includes('T') ? localTime.format(new Date(completed)) : completed;
    if (!time.startsWith(`${month}-`)) return [];
    const score = properties.Score.select?.name ?? '';
    return [{
      type: properties.Type.select?.name ?? '', time, score, stars: (score.match(/[⭐★]/g) || []).length,
      name: plainText(properties.Name.title).trim() || '未命名作品',
      comment: plainText(properties.评论.rich_text).trim() || '未填写评价',
    }];
  });
  const groups = categories.map(({ title, types, unit }) => {
    const entries = works.filter(work => types.includes(work.type));
    const rated = entries.filter(work => work.stars).sort((a, b) =>
      b.stars - a.stars || b.time.localeCompare(a.time) || a.name.localeCompare(b.name, 'zh-CN'));
    const cutoff = rated[2]?.stars ?? 1;
    const highScores = rated.filter(work => work.stars >= cutoff);
    const count = `${title} ${entries.length} ${unit}`;
    return { count, lines: [
      count,
      ...(highScores.length
        ? highScores.map(work => `《${work.name}》 · ${work.score} · ${work.time}\n${work.comment}`)
        : [entries.length ? '暂无评分' : '本月无完成记录']),
    ].join('\n\n') };
  });
  return { summary: groups.map(group => group.count).join(' · '), text: groups.map(group => group.lines).join('\n\n') };
}

export async function readReadingRecap(month: string) {
  return (await kv.get<Receipt>(monthKey(month)))?.text ?? null;
}

export async function sendReadingRecap(date: string) {
  if (!date.endsWith('-01')) return 'skipped';
  const month = previousMonth(date);
  const key = monthKey(month);
  const saved = await kv.get<Receipt>(key);
  if (saved?.confirmed) return 'sent';
  const [year, number] = month.split('-');
  const title = saved?.text.split('\n')[0] ?? `🧾 ${year} 年 ${Number(number)} 月书影剧月报`;
  const taskContent = (receipt: Receipt) => receipt.text.length <= 7_500 ? receipt.text
    : `${title}\n\n${receipt.summary}\n\n完整评分和评价\nhttps://www.bonbills.cn/api/notion-readinglist?month=${month}`;
  const connection = await kv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
  if (!connection) return 'ticktick-disconnected';
  const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
  const api = new TickTickOpenApiClient(token, process.env.TICKTICK_API_BASE_URL?.trim() || undefined);
  let receipt = saved;
  let task: TickTickTask | undefined;
  if (receipt) {
    if (receipt.taskId) task = await api.getTask(receipt.projectId, receipt.taskId);
    else {
      const { tasks } = await api.getProjectData(receipt.projectId);
      const candidates = tasks.filter(item => item.title === title && item.content?.startsWith(`${title}\n`));
      if (candidates.length === 1) task = await api.getTask(receipt.projectId, candidates[0].id);
    }
  } else {
    const credentials = await notionCredentials('legacy').catch(() => null);
    if (!credentials) return 'notion-disconnected';
    const notionToken = credentials.token;
    const { summary, text } = formatReadingRecap(month, await loadCompleted(notionToken, month, date.slice(0, 7)));
    if (getShanghaiDate() !== date) return 'skipped';
    const reminder = `${date}T00:00:00.000+0800`;
    receipt = { text: `${title}\n\n${text}`, summary, projectId: connection.projectId, reminder, isAllDay: true };
    // Reserve before sending. A lost write response is reconciled without creating another task.
    if (!await kv.set(key, receipt, { nx: true })) return 'pending';
    const created = await api.createTask({
      projectId: receipt.projectId, title, content: taskContent(receipt), timeZone: 'Asia/Shanghai', isAllDay: true,
      startDate: reminder, dueDate: reminder, priority: 5, reminders: [],
    });
    if (!created?.id || created.projectId !== receipt.projectId) return 'unconfirmed';
    receipt.taskId = created.id;
    await kv.set(key, receipt);
    task = await api.getTask(receipt.projectId, receipt.taskId);
  }
  if (!task?.id || task.projectId !== receipt.projectId || task.title !== title
      || task.content?.replace(/\r\n/g, '\n') !== taskContent(receipt)
      || Date.parse(task.startDate ?? '') !== Date.parse(receipt.reminder)
      || (receipt.isAllDay
        ? task.isAllDay !== true || task.priority !== 5 || Boolean(task.reminders?.length)
          || Date.parse(task.dueDate ?? '') !== Date.parse(receipt.reminder)
        : !task.reminders?.includes('TRIGGER:PT0S'))) return 'unconfirmed';
  await kv.set(key, { ...receipt, taskId: task.id, confirmed: true });
  return 'sent';
}
