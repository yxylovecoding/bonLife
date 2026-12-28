import { createHash } from 'node:crypto';
import { verifiedTodoReceipt } from './_bonLifeReceiptProof.js';
import type { StorageOperation } from './_storageScriptIds.js';
import type { StorageTransaction } from './_tursoTransaction.js';
import { WELL_KINDS, type WellDay, type WellEdit, type WellEntries } from '../src/utils/lifeWell.js';
import { EMPTY_MAKEUP } from '../src/utils/lifeMakeup.js';

const json = (raw: string) => JSON.parse(raw);
const photoValue = (raw: string) => raw.startsWith('"') ? String(json(raw)) : raw;
const validator = (photo: string) => `photo-v2-${createHash('sha1').update(photo).digest('hex')}`;
const bytes = (value: string) => Buffer.byteLength(value, 'utf8');

// Ports of the project's finite set of Redis scripts. The caller provides one
// primary transaction, so checks and writes cannot race another request.
export async function runStorageOperation(tx: StorageTransaction, operation: StorageOperation, keys: string[], args: string[]): Promise<unknown> {
  const [key, second, third, fourth, fifth, sixth] = keys;
  switch (operation) {
    case 'bonlife-native-cas': {
      const receipt=await tx.get(second);if(receipt)return receipt===args[2]?1:-1;
      const current=args[3]?await tx.hget(key,args[3]):await tx.get(key);
      if((current??'null')!==args[0])return 0;
      if(!args[3])await tx.set(key,args[1]);else if(args[4]==='delete')await tx.hdel(key,[args[3]]);else await tx.hset(key,{[args[3]]:args[1]});
      await tx.set(second,args[2],{ex:2592000});return 1;
    }
    case 'release-lock':
      return await tx.get(key) === args[0] ? tx.remove(key) : 0;
    case 'renew-outlook-lock':
      return await tx.get(key) === args[0] ? tx.expire(key, 180) : 0;
    case 'release-email': {
      const raw = await tx.get(key);
      return raw && json(raw).attempt === args[0] ? tx.remove(key) : 0;
    }
    case 'clear-pending-op': {
      // 待查标记原子清号：核对归属与删除同一事务，仅 previewId 相符才删除（军师复审退回 1）。
      const raw = await tx.get(key);
      return raw && json(raw).previewId === args[0] ? tx.remove(key) : 0;
    }
    case 'register-bonlife-pending':
    case 'ack-bonlife-pending': {
      const bindingRaw = await tx.get(second);
      const previewRaw = await tx.get(third);
      if (!bindingRaw || !previewRaw) return 0;
      const binding = json(bindingRaw), preview = json(previewRaw);
      const [bindingId, accountId, authVersion, previewId] = args;
      if (binding.status !== 'active' || binding.bindingId !== bindingId || binding.bonAccountId !== accountId
        || Number(binding.authVersion || 1) !== Number(authVersion)
        || preview.previewId !== previewId || preview.bindingId !== bindingId
        || preview.bonAccountId !== accountId || Number(preview.authVersion || 1) !== Number(authVersion)) return 0;
      const modules = Array.isArray(binding.modules) ? binding.modules : [];
      if (!modules.includes(preview.module)) return 0;
      if (operation === 'register-bonlife-pending') {
        const writeModules = Array.isArray(binding.writeModules) ? binding.writeModules : [];
        if (!writeModules.includes(preview.module) || preview.module !== args[4] || preview.action !== args[5]
          || String(preview.retainUntil) !== args[6] || Number(preview.retainUntil) <= tx.now) return 0;
        await tx.hset(key, { [previewId]: JSON.stringify({ previewId, module: preview.module, action: preview.action, retainUntil: preview.retainUntil }) });
        const entry = await tx.key(key);
        const expiry = Number(preview.retainUntil);
        if (entry?.expiresAt === null || entry.expiresAt > expiry) await tx.expire(key, Math.floor((expiry - tx.now) / 1000));
        return 1;
      }
      const raw = await tx.hget(key, previewId);
      if (!raw) return 0;
      const index = json(raw), result = preview.result || {};
      if (index.module !== preview.module || index.action !== preview.action || Number(index.retainUntil) <= tx.now) return 0;
      if (preview.status === 'done') {
        const receiptVerified = preview.module === 'done' ? verifiedTodoReceipt(preview)
          : preview.module === 'well' && preview.action === 'add' && preview.changes?.resource === 'eyes' && result.readbackVerified === true;
        if (!receiptVerified) return 0;
      }
      if (!['done', 'uncertain', 'committing'].includes(preview.status)) return 0;
      await tx.hdel(key, [previewId]);
      if (fourth) {
        const receipt = await tx.key(fourth);
        if (!receipt) await tx.set(fourth, args[5], { px: Math.max(1, Number(preview.retainUntil) - tx.now) });
      }
      return 1;
    }
    case 'compare-set':
      if (await tx.get(key) !== args[0]) return 0;
      await tx.set(key, args[1]); return 1;
    case 'save-periods':
    case 'save-outlook-done':
    case 'save-training': {
      const connection = await tx.get(key);
      if (!connection) return 0;
      const data = json(connection);
      if ((operation === 'save-training' ? data.encryptedToken?.data : data.id) !== args[0]) return 0;
      const raw = await tx.get(second);
      const previous = raw ? json(raw) : null;
      if (operation === 'save-periods') {
        if (previous ? previous.requestedAt !== Number(args[3]) : Number(args[3]) !== 0) return -1;
      } else if (previous && previous.requestedAt > Number(args[operation === 'save-training' ? 2 : 1])) return 0;
      await tx.set(second, args[operation === 'save-training' ? 1 : 2]); return 1;
    }
    case 'save-done': {
      const connection = await tx.get(key);
      if (!connection || json(connection).encryptedToken?.data !== args[0]) return 0;
      await tx.hset(second, Object.fromEntries(json(args[1]).map((item: { id: string }) => [item.id, JSON.stringify(item)])));
      await tx.hset(fourth, json(args[3]));
      const previous = await tx.get(third);
      if (!previous || json(previous) < args[2]) await tx.set(third, JSON.stringify(args[2]));
      return 1;
    }
    case 'read-make-quota': {
      const entry = await tx.key(key);
      if (!entry) return [0, 0];
      if (entry.kind !== 'zset') throw new Error('Storage type mismatch');
      const { rows } = await tx.query('SELECT score FROM storage_zset WHERE key=? AND score>? ORDER BY score,member', [key, Number(args[0])]);
      return [rows.length, rows.length >= 200 ? Number(rows[rows.length - 200].score) : 0];
    }
    case 'reserve-make': {
      await tx.ensureKind(key, 'zset');
      await tx.query('DELETE FROM storage_zset WHERE key=? AND score<=?', [key, Number(args[0]) - 2_764_800_000]);
      const count = await tx.query('SELECT COUNT(*) AS count FROM storage_zset WHERE key=?', [key]);
      if (Number(count.rows[0].count) >= 200) return 0;
      await tx.query(`INSERT INTO storage_zset(key,member,score) VALUES (?,?,?)
        ON CONFLICT(key,member) DO UPDATE SET score=excluded.score`, [key, args[1], Number(args[0])]);
      await tx.expire(key, 2_764_800); return 1;
    }
    case 'move-clothes': {
      const receipt = await tx.get(second);
      if (receipt) {
        const previous = json(receipt);
        return previous.signature !== args[3] ? [-3, ''] : [1, JSON.stringify(previous.value)];
      }
      const entry = await tx.key(key);
      if (!entry) return [0, ''];
      if (entry.kind !== 'hash') throw new Error('Storage type mismatch');
      const checks: { id: string; revision: string }[] = json(args[0]);
      const found = new Map<string, string>();
      for (let offset = 0; offset < checks.length; offset += 500) {
        const ids = checks.slice(offset, offset + 500).map(item => item.id);
        const rows = await tx.query(`SELECT field,value FROM storage_hash WHERE key=? AND field IN (${ids.map(() => '?').join(',')})`, [key, ...ids]);
        for (const row of rows.rows) found.set(String(row.field), String(row.value));
      }
      const items = [];
      const city = json(args[1]);
      for (const check of checks) {
        const raw = found.get(check.id), item = raw ? json(raw) : null;
        if (!item || item.deleted || item.status === '已丢弃' || item.revision !== check.revision) return [0, ''];
        item.revision = args[2];
        if (city === null) delete item.storageCity; else item.storageCity = city;
        items.push(item);
      }
      const value = { items };
      await tx.hset(key, Object.fromEntries(items.map(item => [item.id, JSON.stringify(item)])));
      await tx.set(second, JSON.stringify({ signature: args[3], value }), { ex: 2_592_000 });
      return [1, JSON.stringify(value)];
    }
    case 'save-clothes': {
      const receipt = await tx.get(second);
      if (receipt) {
        const previous = json(receipt);
        return previous.signature !== args[6] ? [-3, ''] : [1, JSON.stringify(previous.value)];
      }
      const raw = await tx.hget(key, args[0]);
      if ((raw ? json(raw).revision : '') !== args[1]) return [0, raw ?? ''];
      for (const check of json(args[5])) {
        const item = await tx.hget(third, check.id);
        const value = item ? json(item) : null;
        if (!value || value.deleted || !['可穿', '待洗'].includes(value.status) || value.revision !== check.revision) return [-2, ''];
      }
      if (fourth !== undefined && fourth !== '') {
        if (args[4] !== '') await tx.set(fourth, args[4], { nx: true });
        else if (!await tx.key(fourth)) return [-1, ''];
      }
      await tx.hset(key, { [args[0]]: args[3] });
      await tx.set(second, JSON.stringify({ signature: args[6], value: json(args[3]) }), { ex: 2_592_000 });
      return [1, args[3]];
    }
    case 'save-well': {
      const [date, mutation, payload, signature] = args;
      const edit: WellEdit = json(payload);
      const readDay = async (): Promise<WellDay> => {
        const entries = {} as WellEntries;
        for (const kind of WELL_KINDS) {
          const raw = await tx.hget(key, `${kind}:${date}`);
          entries[kind] = raw ? json(raw) : { text: '', revision: '' };
          delete entries[kind].makeup;
        }
        const shared = await tx.hget(key, `makeup:${date}`);
        return { entries, makeup: shared ? json(shared).makeup : { ...EMPTY_MAKEUP } };
      };
      const current = await readDay();
      const receipt = await tx.get(third);
      if (receipt) return [receipt === signature ? 1 : -1, JSON.stringify(current)];
      if (WELL_KINDS.some(kind => edit.entries[kind] && edit.entries[kind]!.revision !== current.entries[kind].revision)
        || edit.makeup && edit.makeup.revision !== current.makeup.revision) return [0, JSON.stringify(current)];
      for (const kind of WELL_KINDS) {
        const entry = edit.entries[kind];
        if (!entry) continue;
        const next = { ...entry, revision: mutation };
        if (kind !== 'mood' && next[kind] === undefined) Object.assign(next, { [kind]: current.entries[kind][kind] });
        const field = `${kind}:${date}`;
        await tx.hset(key, { [field]: JSON.stringify(next) });
        if (kind === 'eyes' || kind === 'discomfort') await tx.hset(second, { [field]: JSON.stringify(next) });
      }
      if (edit.makeup) await tx.hset(key, { [`makeup:${date}`]: JSON.stringify({ text: '', revision: mutation,
        makeup: { ...edit.makeup, revision: mutation } }) });
      await tx.set(third, signature, { ex: 2_592_000 });
      return [1, JSON.stringify(await readDay())];
    }
    case 'save-life-entry': {
      const raw = await tx.hget(key, args[0]);
      const current = raw ? json(raw) : { revision: '', text: '' };
      const makeupKey = args[5];
      const shared = makeupKey ? await tx.hget(key, makeupKey) : null;
      let makeup = shared ? json(shared).makeup : undefined;
      const decorated = (value: string) => {
        if (!makeup) return value;
        return JSON.stringify({ ...(value ? json(value) : { revision: '', text: '' }), makeup });
      };
      if (current.revision === args[2]) return [1, decorated(raw ?? '')];
      if (current.revision !== args[1]) return [0, decorated(raw ?? '')];
      let encoded = args[3];
      if (!['cycle', 'skin-settings'].includes(args[4])) {
        const next = json(encoded);
        if (next.makeup && makeupKey) {
          if (next.makeup.revision !== (makeup?.revision ?? '')) return [0, decorated(raw ?? '')];
          if (!makeup || next.makeup.face !== makeup.face || next.makeup.eyes !== makeup.eyes) {
            makeup = { ...next.makeup, revision: args[2] };
            await tx.hset(key, { [makeupKey]: JSON.stringify({ text: '', revision: args[2], makeup }) });
          }
        }
        delete next.makeup;
        for (const field of ['skin', 'eyes', 'discomfort', 'body', 'training']) {
          if (next[field] === undefined) next[field] = current[field];
        }
        encoded = JSON.stringify(next);
      }
      await tx.hset(key, { [args[0]]: encoded });
      if (second !== undefined) await tx.hset(second, { [args[0]]: encoded });
      return [1, decorated(encoded)];
    }
    case 'read-photo': {
      const raw = await tx.get(key);
      if (!raw) return ['', ''];
      const photo = photoValue(raw);
      const etag = photo.startsWith('{') ? json(photo).validator : validator(photo);
      return [etag, json(args[0]).some((tag: string) => tag === `"${etag}"` || tag === '*') ? '' : photo];
    }
    case 'compress-photo':
    case 'migrate-photo': {
      const raw = await tx.get(key);
      if (raw === null) return [-1, 0];
      const compress = operation === 'compress-photo';
      if (raw.startsWith('{')) return [compress ? -3 : 0, 0];
      const photo = photoValue(raw);
      if (compress && (bytes(args[1]) >= bytes(raw) || photo === args[1])) return [0, 0];
      if (validator(photo) !== args[0]) return [-2, 0];
      await tx.set(key, args[1], { keepTtl: true });
      return [1, Math.max(0, bytes(raw) - bytes(args[1]))];
    }
    case 'wear-page': {
      // Filter in SQL: old history does not traverse the database/API boundary.
      const entry = await tx.key(key);
      if (!entry) return [];
      if (entry.kind !== 'hash') throw new Error('Storage type mismatch');
      const condition = args[1] === 'day' ? `json_extract(value,'$.date')=?`
        : `COALESCE(json_extract(value,'$.kind'),'')<>'styled' AND json_extract(value,'$.date')<=?`;
      const result = await tx.query(`WITH records AS (
        SELECT value,json_extract(value,'$.date') AS date FROM storage_hash WHERE key=? AND ${condition}
      ), days AS (SELECT DISTINCT date FROM records ORDER BY date DESC LIMIT 30)
      SELECT value FROM records WHERE date >= (SELECT MIN(date) FROM days)`, [key, args[0]]);
      return result.rows.map(row => row.value);
    }
    case 'photo-sizes': {
      // Resolve references and measure bytes in SQL, never download image bodies.
      const result = await tx.query(`WITH live_hash AS (
        SELECT h.key,h.value FROM storage_hash h JOIN storage_keys k ON k.key=h.key
        WHERE h.key IN (?,?) AND k.kind='hash' AND (k.expires_at IS NULL OR k.expires_at>?)
      ), ids AS (
        SELECT json_extract(value,'$.photoId') AS id FROM live_hash WHERE key=?
        UNION SELECT json_extract(item.value,'$.photoId') FROM live_hash h,json_each(h.value,'$.items') item WHERE h.key=?
      ) SELECT ids.id,length(CAST(k.value AS BLOB)) AS bytes FROM ids JOIN storage_keys k ON k.key=?||ids.id
      WHERE typeof(ids.id)='text' AND ids.id<>'' AND ids.id NOT GLOB '*[^a-zA-Z0-9-]*'
        AND k.kind='string' AND (k.expires_at IS NULL OR k.expires_at>?)
        AND length(CAST(k.value AS BLOB))>? AND substr(k.value,1,1)<>'{'`,
      [key, second, tx.now, key, second, third, tx.now, Number(args[0])]);
      return result.rows.map(row => [row.id, Number(row.bytes)]);
    }
    case 'consume-bonfit-bind': {
      const raw = await tx.get(key);
      if (!raw) return [0, ''];
      const code = json(raw);
      if (Number(code.expiresAt) <= Number(args[0])) {
        await tx.remove(key);
        return [-1, ''];
      }
      if (code.bonAccountId !== args[1]) return [-2, ''];
      const currentRaw = await tx.get(second);
      const current = currentRaw ? json(currentRaw) : null;
      if (current?.status === 'active') return [2, ''];
      const previous = current?.bonAccountId || '';
      if (previous !== args[5]) return [3, ''];
      const next = json(args[2]);
      if (next.bonAccountId !== code.bonAccountId || next.status !== 'active' || next.bindingId !== args[4]) return [-2, ''];
      await tx.set(second, args[2]);
      await tx.hset(third, { [args[3]]: args[4] });
      if (previous && previous !== next.bonAccountId && fourth && fourth !== third) await tx.hdel(fourth, [args[3]]);
      await tx.remove(key);
      return [1, args[2]];
    }
    case 'revoke-bonfit-bind': {
      const raw = await tx.get(key);
      if (!raw) return [0, ''];
      const current = json(raw);
      if (args[0] === 'self') {
        if (current.status !== 'active') return [2, ''];
      } else if (args[0] === 'account') {
        if (current.bonAccountId !== args[1] || current.bindingId !== args[2]) return [0, ''];
        if (current.status !== 'active') return [2, raw];
      } else return [-1, ''];
      current.status = 'revoked';
      current.revokedAt = args[3];
      current.authVersion = Number(current.authVersion || 1) + 1;
      const encoded = JSON.stringify(current);
      await tx.set(key, encoded);
      return [1, encoded];
    }
    case 'consume-site-bind': {
      const mode = args[5];
      if (mode === 'code') {
        const raw = await tx.get(key);
        if (!raw) return [0, ''];
        const code = json(raw);
        if (Number(code.expiresAt) <= Number(args[0])) {
          await tx.remove(key);
          return [-1, ''];
        }
        if (code.bonAccountId !== args[1]) return [-2, ''];
      } else if (mode === 'reuse') {
        const legacyRaw = fourth ? await tx.get(fourth) : null;
        if (!legacyRaw) return [-3, ''];
        const legacy = json(legacyRaw);
        if (legacy.status !== 'active' || legacy.bonAccountId !== args[1] || legacy.bindingId !== args[6]) return [-3, ''];
      } else return [-4, ''];
      const currentRaw = await tx.get(second);
      if (currentRaw) {
        const current = json(currentRaw);
        if (current.status === 'active') return [2, ''];
      }
      const next = json(args[2]);
      if (next.bonAccountId !== args[1] || next.status !== 'active' || next.bindingId !== args[4]) return [-2, ''];
      await tx.set(second, args[2]);
      await tx.hset(third, { [args[3]]: args[4] });
      if (mode === 'code') await tx.remove(key);
      return [1, args[2]];
    }
    case 'write-bonlife-record': {
      // 与 WRITE_BONLIFE_RECORD 同一语义：版本核对与写入在一个事务内，只能一个成功。
      const raw = await tx.hget(key, args[0]);
      const mode = args[1];
      if (raw !== null && raw !== '') {
        const cur = json(raw);
        if (mode === 'add') return [0, raw];
        if ((cur.revision ?? '') !== args[2]) return [-2, raw];
        if (mode === 'delete') { await tx.hdel(key, [args[0]]); return [1, '']; }
        await tx.hset(key, { [args[0]]: args[3] });
        return [1, args[3]];
      }
      if (mode === 'add') { await tx.hset(key, { [args[0]]: args[3] }); return [1, args[3]]; }
      return [-1, ''];
    }
    case 'update-bonlife-preview': {
      const entry = await tx.key(key);
      const raw = entry?.value ?? null;
      if (!raw) return [0, ''];
      const previousExpiry = entry?.expiresAt ?? null;
      const writeRecord = async (record: unknown) => {
        const encoded = JSON.stringify(record);
        if (previousExpiry !== null) {
          const remaining = previousExpiry - tx.now;
          if (remaining <= 0) { await tx.remove(key); return null; }
          await tx.set(key, encoded, { px: remaining });
        } else {
          await tx.set(key, encoded);
        }
        return encoded;
      };
      const rec = json(raw);
      const mode = args[0];
      if (mode === 'claim') {
        if (rec.status !== 'pending') return [2, raw];
        if (Number(rec.expiresAt) <= Number(args[1])) {
          rec.status = 'expired';
          rec.updatedAt = args[2];
          return [3, await writeRecord(rec) ?? ''];
        }
        const bindingRaw = second ? await tx.get(second) : null;
        if (!bindingRaw) return [4, raw];
        const binding = json(bindingRaw);
        if (binding.status !== 'active' || binding.bindingId !== args[3]
          || Number(binding.authVersion || 1) !== Number(args[4])) return [4, raw];
        if (rec.bindingId !== args[3]) return [4, raw];
        // 整版复审返修：五模块预览在 claim 内按当前绑定复核读/写权（与 Lua UPDATE_BONLIFE_PREVIEW 一致）。
        // 预览后仅撤写权（版本不变）时上方校验仍通过；此处缺权返回 4、保持 pending、零业务写。
        if (rec.module === 'fit' || rec.module === 'well' || rec.module === 'bills'
          || rec.module === 'clothes' || rec.module === 'log' || rec.module === 'done') {
          const modules = Array.isArray(binding.modules) ? binding.modules : [];
          const writeModules = Array.isArray(binding.writeModules) ? binding.writeModules : [];
          if (!modules.includes(rec.module) || !writeModules.includes(rec.module)) return [4, raw];
        }
        rec.status = 'committing';
        rec.updatedAt = args[2];
        if (third && (rec.module === 'done'
          || rec.module === 'well' && rec.action === 'add' && rec.changes?.resource === 'eyes')) {
          if (typeof rec.retainUntil !== 'number' || rec.retainUntil <= Number(args[1])) return [5, raw];
          await tx.hset(third, { [rec.previewId]: JSON.stringify({ previewId: rec.previewId, module: rec.module, action: rec.action, retainUntil: rec.retainUntil }) });
          const indexKey = await tx.key(third);
          if (indexKey?.expiresAt === null || indexKey.expiresAt > rec.retainUntil) await tx.expire(third, Math.floor((rec.retainUntil - tx.now) / 1000));
        }
        return [1, await writeRecord(rec) ?? ''];
      }
      if (mode === 'finish') {
        if (rec.status !== 'committing') return [2, raw];
        rec.status = args[5];
        rec.updatedAt = args[2];
        if (args[6]) {
          rec.result = json(args[6]);
          if (rec.module === 'done' && args[5] === 'done') {
            rec.changes = rec.changes || {};
            rec.changes.receiptProof = rec.result;
          }
        }
        if (third && args[5] !== 'uncertain' && (rec.module === 'done'
          || rec.module === 'well' && rec.action === 'add' && rec.changes?.resource === 'eyes')) {
          await tx.hset(third, { [rec.previewId]: JSON.stringify({ previewId: rec.previewId, module: rec.module, action: rec.action, retainUntil: rec.retainUntil }) });
          const indexKey = await tx.key(third);
          if (indexKey?.expiresAt === null || indexKey.expiresAt > rec.retainUntil) await tx.expire(third, Math.floor((rec.retainUntil - tx.now) / 1000));
        }
        return [1, await writeRecord(rec) ?? ''];
      }
      if (mode === 'cancel') {
        if (rec.status === 'cancelled') return [1, raw];
        if (rec.status !== 'pending') return [2, raw];
        rec.status = 'cancelled';
        rec.updatedAt = args[2];
        return [1, await writeRecord(rec) ?? ''];
      }
      return [-1, ''];
    }
    case 'c10-create': {
      if(await tx.get(key)||await tx.get(second))return 0;
      const preview=json(args[0]),result=json(args[1]);
      const clock=await tx.sql.execute("SELECT CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AS value");
      const primaryNow=Number(clock.rows[0].value);
      preview.expiresAt=result.expiresAt=primaryNow+Number(args[2])*1000;result.createdAt=primaryNow;
      if(preview.kind!=='minitool-day-c10-r1'||preview.resultRef!==result.resultRef||preview.bindingId!==result.bindingId)throw Error('invalid C10 record');
      await tx.set(key,JSON.stringify(preview),{ex:Number(args[2])});
      await tx.set(second,JSON.stringify(result));
      return preview.expiresAt;
    }
    case 'c10-result': {
      const clock=await tx.sql.execute("SELECT CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AS value");
      const primaryNow=Number(clock.rows[0].value);
      const raw=await tx.get(key);if(!raw)return '';
      const result=json(raw),bindingRaw=await tx.get(second);
      if(!bindingRaw)return '';
      const binding=json(bindingRaw);
      if(result.subject!==args[0]||result.accountId!==args[1]||result.bindingId!==args[2]
        ||binding.status!=='active'||binding.bindingId!==args[2]||binding.bonAccountId!==args[1])return '';
      if(result.status==='pending'&&primaryNow>=Number(result.expiresAt)){
        await tx.remove(args[3]+result.previewId);
        result.status='not_saved';result.committed=false;result.updatedAt=primaryNow;
        await tx.set(key,JSON.stringify(result));
      }
      return JSON.stringify(result);
    }
    case 'c10-cancel': {
      const raw=await tx.get(key);if(!raw)return [-1,''];const preview=json(raw);
      if(preview.kind!=='minitool-day-c10-r1'||preview.subject!==args[0]||preview.accountId!==args[1]||preview.bindingId!==args[2])return [-1,''];
      const resultRaw=await tx.get(second);if(!resultRaw)return [-1,''];const result=json(resultRaw);
      if(result.status!=='pending'||result.resultRef!==preview.resultRef)return [-1,''];
      result.status='not_saved';result.committed=false;result.updatedAt=tx.now;
      await tx.set(second,JSON.stringify(result));await tx.remove(key);return [1,''];
    }
    case 'c10-commit': {
      const clock=await tx.sql.execute("SELECT CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AS value");
      const primaryNow=Number(clock.rows[0].value);
      const resultRaw=await tx.get(keys[6]);
      if(!resultRaw)return [-1,''];
      const result=json(resultRaw);
      if(result.subject!==args[0]||result.bindingId!==args[1]||result.accountId!==args[2]||result.resultRef!==args[11]||result.previewId!==args[12]||result.status!=='pending')return [-1,''];
      const finish=async(code:number,value:string)=>{
        result.status=code===1?'saved':'not_saved';result.committed=code===1;result.updatedAt=primaryNow;
        if(code===1)result.revision=args[9];
        await tx.set(keys[6],JSON.stringify(result));return [code,value];
      };
      const previewRaw = await tx.get(key);
      if (!previewRaw) return [-1, ''];
      const preview = json(previewRaw);
      if (preview.kind !== 'minitool-day-c10-r1' || preview.subject !== args[0] || preview.accountId !== args[2] || preview.date !== args[10] || preview.resultRef!==args[11]) {
        return [-1, ''];
      }
      if (Number(preview.expiresAt) <= primaryNow) {
        await tx.remove(key);
        return finish(-2, '');
      }
      const bindingRaw = await tx.get(fourth);
      if (!bindingRaw) {
        await tx.remove(key);
        return finish(-3, '');
      }
      const binding = json(bindingRaw);
      if (binding.status !== 'active' || binding.bindingId !== args[1] || binding.bonAccountId !== args[2] || preview.bindingId !== args[1]) {
        await tx.remove(key);
        return finish(-3, '');
      }
      const grantRaw = await tx.get(fifth);
      if (grantRaw) {
        const grant = json(grantRaw);
        if (grant.subject !== args[0] || grant.bindingId !== args[1] || grant.accountId !== args[2]
            || grant.scope !== 'day-edit-v1' || grant.revokedAt !== null || grant.version !== args[4]
            || preview.grantVersion !== args[4]) {
          await tx.remove(key);
          return finish(-4, '');
        }
      } else if (args[5] !== '1' || args[4] !== 'env' || preview.grantVersion !== 'env') {
        await tx.remove(key);
        return finish(-4, '');
      }
      const settingsRaw = await tx.hget(sixth, 'trainingProjects');
      let libraryRevision = '';
      if (settingsRaw) {
        const settings = json(settingsRaw);
        if (settings && typeof settings.revision === 'string') libraryRevision = settings.revision;
      }
      if (libraryRevision !== args[6] || preview.libraryRevision !== args[6]) {
        await tx.remove(key);
        return finish(-5, '');
      }
      const currentRaw = await tx.hget(second, args[7]);
      let currentRevision = '';
      let current: Record<string, unknown> | null = null;
      if (currentRaw) {
        current = json(currentRaw);
        if (current && typeof current.revision === 'string') currentRevision = current.revision;
      }
      if (currentRevision !== args[8] || preview.baseRevision !== args[8]) {
        await tx.remove(key);
        return finish(-6,currentRaw ?? '');
      }
      const nextEntry: Record<string, unknown> = { ...(current ?? {}) };
      nextEntry.text = preview.text ?? '';
      nextEntry.revision = args[9];
      nextEntry.training = preview.record;
      const encoded = JSON.stringify(nextEntry);
      await tx.hset(second, { [args[7]]: encoded });
      await tx.hset(third, { [args[7]]: encoded });
      await tx.remove(key);
      return finish(1,encoded);
    }
    case 'commit-minitool-day': {
      const previewRaw = await tx.get(key);
      if (!previewRaw) return [-1, ''];
      const preview = json(previewRaw);
      if (preview.kind !== 'minitool-day' || preview.subject !== args[0] || preview.accountId !== args[2] || preview.date !== args[10]) {
        return [-1, ''];
      }
      if (Number(preview.expiresAt) <= Number(args[3])) {
        await tx.remove(key);
        return [-2, ''];
      }
      const bindingRaw = await tx.get(fourth);
      if (!bindingRaw) {
        await tx.remove(key);
        return [-3, ''];
      }
      const binding = json(bindingRaw);
      if (binding.status !== 'active' || binding.bindingId !== args[1] || binding.bonAccountId !== args[2] || preview.bindingId !== args[1]) {
        await tx.remove(key);
        return [-3, ''];
      }
      const grantRaw = await tx.get(fifth);
      if (grantRaw) {
        const grant = json(grantRaw);
        if (grant.subject !== args[0] || grant.bindingId !== args[1] || grant.accountId !== args[2]
            || grant.scope !== 'day-edit-v1' || grant.revokedAt !== null || grant.version !== args[4]
            || preview.grantVersion !== args[4]) {
          await tx.remove(key);
          return [-4, ''];
        }
      } else if (args[5] !== '1' || args[4] !== 'env' || preview.grantVersion !== 'env') {
        await tx.remove(key);
        return [-4, ''];
      }
      const settingsRaw = await tx.hget(sixth, 'trainingProjects');
      let libraryRevision = '';
      if (settingsRaw) {
        const settings = json(settingsRaw);
        if (settings && typeof settings.revision === 'string') libraryRevision = settings.revision;
      }
      if (libraryRevision !== args[6] || preview.libraryRevision !== args[6]) {
        await tx.remove(key);
        return [-5, ''];
      }
      const currentRaw = await tx.hget(second, args[7]);
      let currentRevision = '';
      let current: Record<string, unknown> | null = null;
      if (currentRaw) {
        current = json(currentRaw);
        if (current && typeof current.revision === 'string') currentRevision = current.revision;
      }
      if (currentRevision !== args[8] || preview.baseRevision !== args[8]) {
        await tx.remove(key);
        return [-6, currentRaw ?? ''];
      }
      const nextEntry: Record<string, unknown> = { ...(current ?? {}) };
      nextEntry.text = preview.text ?? '';
      nextEntry.revision = args[9];
      nextEntry.training = preview.record;
      const encoded = JSON.stringify(nextEntry);
      await tx.hset(second, { [args[7]]: encoded });
      await tx.hset(third, { [args[7]]: encoded });
      await tx.remove(key);
      return [1, encoded];
    }
    case 'cancel-minitool-preview': {
      const previewRaw = await tx.get(key);
      if (!previewRaw) return [-1, ''];
      const preview = json(previewRaw);
      if (preview.kind !== 'minitool-day' || preview.subject !== args[0] || preview.accountId !== args[1]) return [-1, ''];
      if (Number(preview.expiresAt) <= Number(args[2])) {
        await tx.remove(key);
        return [-2, ''];
      }
      await tx.remove(key);
      return [1, ''];
    }
  }
}
