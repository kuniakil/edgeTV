/**
 * 一次性遷移腳本：把 N100 Redis 的資料搬到 EdgeOne Blob。
 *
 * 用法：
 *   node scripts/migrate-redis-to-blob.mjs <redis-dump.json>
 *
 * 資料格式（由 redis-cli --json 產生）：
 *   { "admin:config": { "type": "string", "data": "..." }, ... }
 *
 * 對應關係（與 src/lib/edgeone-blob.db.ts 的 adapter 一致）：
 *   Redis string → { t:'string', v: <字串> }
 *   Redis hash   → { t:'hash',   v: { field: <物件> } }
 *   Redis list   → { t:'list',   v: [ ... ] }
 *   Redis set    → { t:'set',    v: [ ... ] }
 *
 * ⚠️ Redis 的 hash value 是 **JSON 字串**（上游 `getPlayRecord` 會 JSON.parse），
 *    而 Blob adapter 直接存物件 → 遷移時必須把可解析的 JSON 字串轉成物件。
 */

import { readFileSync } from 'node:fs';

import { getStore } from '@edgeone/pages-blob';

const dumpPath = process.argv[2];
if (!dumpPath) {
  console.error('usage: node scripts/migrate-redis-to-blob.mjs <redis-dump.json>');
  process.exit(1);
}

const token = process.env.EDGEONE_BLOB_TOKEN;
const projectId = process.env.EDGEONE_BLOB_PROJECT_ID;
const storeName = process.env.EDGEONE_BLOB_STORE || 'moontv';
if (!token || !projectId) {
  console.error('需要 EDGEONE_BLOB_TOKEN 與 EDGEONE_BLOB_PROJECT_ID');
  process.exit(1);
}

const raw = JSON.parse(readFileSync(dumpPath, 'utf8'));
const store = getStore({ name: storeName, token, projectId, consistency: 'strong' });

/** Redis hash 的 value 是 JSON 字串 → 盡量轉成物件 */
function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function toDoc(entry) {
  switch (entry.type) {
    case 'string':
      return { t: 'string', v: entry.data };
    case 'hash': {
      const v = {};
      for (const [field, value] of Object.entries(entry.data || {})) {
        v[field] = parseMaybeJson(value);
      }
      return { t: 'hash', v };
    }
    case 'list':
      return { t: 'list', v: entry.data || [] };
    case 'set':
      return { t: 'set', v: entry.data || [] };
    default:
      throw new Error(`不支援的 Redis 型別: ${entry.type}`);
  }
}

const keys = Object.keys(raw).sort();
let ok = 0;
for (const key of keys) {
  const doc = toDoc(raw[key]);
  await store.setJSON(key, doc);
  ok++;
  console.log(`✔ ${key} (${raw[key].type})`);
}
console.log(`\n完成：${ok}/${keys.length} 個 key 已寫入 Blob store "${storeName}"`);
