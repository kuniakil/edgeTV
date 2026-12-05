/* eslint-disable no-console, @typescript-eslint/no-explicit-any, @typescript-eslint/no-non-null-assertion */

/**
 * EdgeOne Blob 儲存後端
 *
 * 背景：MoonTV 上游用 Redis 的 hash / set / list / string 四種結構。
 * EdgeOne Pages 的 KV Storage 官方限定「僅 Edge Functions 可用」，而 Next.js
 * 經 OpenNext adapter 產生的是 Node.js Cloud Function（ssr-node），因此 KV 不可用。
 * Blob Storage 則明確支援 Edge Functions 與 Cloud Functions 兩者。
 *
 * 本檔把 Redis 結構映射成 Blob 的「單一 JSON 文件」：
 *   - hash  → 一個 JSON object（欄位 → 值）
 *   - set   → 一個 JSON array
 *   - list  → 一個 JSON array
 *   - string→ 一個 JSON 純量
 *
 * 一致性：固定使用 strong（繞過邊緣快取直讀主儲存），避免讀到舊值。
 * 限制：Blob 沒有原子操作，hash 的讀-改-寫在併發下可能互相覆蓋；
 *      MoonTV 的寫入以單一使用者、低頻為主，此風險可接受。
 */

import { Store, getStore } from '@edgeone/pages-blob';

import { AdminConfig } from './admin.types';
import { hashPassword, isHashed, verifyPassword } from './password';
import { Favorite, IStorage, PlayRecord, SkipConfig } from './types';

// 搜索历史最大条数
const SEARCH_HISTORY_LIMIT = 20;

// Blob 單一文件對應的 Redis 資料結構類型
type Doc =
  | { t: 'hash'; v: Record<string, any> }
  | { t: 'set'; v: string[] }
  | { t: 'list'; v: string[] }
  | { t: 'string'; v: string };

function ensureString(value: any): string {
  return String(value);
}

function ensureStringArray(value: any[]): string[] {
  return value.map((item) => String(item));
}

/**
 * 重試包裝器。Blob 的存取走網路，偶發性失敗（逾時、5xx）需要重試。
 *
 * ⚠️ SDK 的 COS 請求沒有自帶 timeout，若資料面連線卡住會一路掛到
 * Cloud Function 逾時（504），整支 API route 跟著死掉。
 * → 這裡額外加上單次操作的上限，讓失敗以例外形式快速回應。
 */
async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  timeoutMs = 20000
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(`Blob operation timed out after ${timeoutMs}ms`)
              ),
            timeoutMs
          )
        ),
      ]);
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || err);
      const retryable =
        /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|429|5\d\d/i.test(
          msg
        );
      if (!retryable || i === maxRetries - 1) {
        throw err;
      }
      console.log(`Blob operation failed, retrying... (${i + 1}/${maxRetries})`);
      console.error('Error:', msg);
      await new Promise((resolve) => setTimeout(resolve, 500 * (i + 1)));
    }
  }
  throw lastError;
}

export class EdgeOneBlobStorage implements IStorage {
  private store: Store | null = null;

  /**
   * 是否處於 `next build` 階段。
   *
   * EdgeOne Blob 需要 runtime 環境的憑證（deployCredential），在 build 期的
   * 頁面資料收集階段呼叫會拋 MISSING_ENVIRONMENT。build 期不需要真實資料，
   * 因此讀取回傳 null、寫入直接略過即可。
   */
  private get isBuildPhase(): boolean {
    return process.env.NEXT_PHASE === 'phase-production-build';
  }

  /**
   * 延遲取得 Store。
   *
   * Store 必須等到第一次實際存取時才建立，避免 build 期初始化失敗。
   *
   * 憑證來源有二：
   * 1. `PAGES_BLOB_DEPLOY_CREDENTIAL`（平台在 runtime 注入）→ 走 SDK 預設路徑
   * 2. `EDGEONE_BLOB_TOKEN` + `EDGEONE_BLOB_PROJECT_ID` → 走 SDK 的 **API token 模式**
   *
   * ⚠️ 實測：OpenNext 產生的 **Node.js Cloud Function 並不會被平台注入
   * `PAGES_BLOB_DEPLOY_CREDENTIAL`**（`process.env` 讀不到），預設路徑會失敗。
   * → 一律改用 API token 模式（SDK 明文支援：`getStore({name, token, projectId})`），
   *   token 直接向 `https://blob-sts.edgeone.site/` 換取 STS 暫時憑證。
   */
  private getStore(): Store {
    if (!this.store) {
      const storeName = process.env.EDGEONE_BLOB_STORE || 'moontv';
      const token = process.env.EDGEONE_BLOB_TOKEN;
      const projectId = process.env.EDGEONE_BLOB_PROJECT_ID;
      if (token && projectId) {
        this.store = getStore({
          name: storeName,
          token,
          projectId,
          consistency: 'strong',
        });
        console.log(
          `EdgeOne Blob store initialized (api-token mode): ${storeName}`
        );
      } else {
        this.store = getStore({ name: storeName, consistency: 'strong' });
        console.log(`EdgeOne Blob store initialized: ${storeName}`);
      }
    }
    return this.store;
  }

  // ---------- Blob 底層操作 ----------

  /** 讀取一個 JSON 文件；不存在回 null */
  private async readDoc(key: string): Promise<Doc | null> {
    if (this.isBuildPhase) return null;
    return withRetry(() =>
      this.getStore().get(key, { type: 'json', consistency: 'strong' })
    );
  }

  /** 寫入一個 JSON 文件 */
  private async writeDoc(key: string, doc: Doc): Promise<void> {
    if (this.isBuildPhase) return;
    await withRetry(() => this.getStore().setJSON(key, doc));
  }

  /** 刪除一個 key */
  private async deleteKey(key: string): Promise<void> {
    if (this.isBuildPhase) return;
    await withRetry(() => this.getStore().delete(key));
  }

  /**
   * 讀取 hash（不存在時視為空 hash）
   * 注意：這是「讀-改-寫」，Blob 不提供原子性。
   */
  private async readHash(key: string): Promise<Record<string, any>> {
    const doc = await this.readDoc(key);
    if (!doc || doc.t !== 'hash') return {};
    return doc.v || {};
  }

  private async writeHash(key: string, field: string, value: any): Promise<void> {
    const current = await this.readHash(key);
    current[field] = value;
    await this.writeDoc(key, { t: 'hash', v: current });
  }

  private async deleteHashField(key: string, field: string): Promise<void> {
    const current = await this.readHash(key);
    if (!(field in current)) return;
    delete current[field];
    await this.writeDoc(key, { t: 'hash', v: current });
  }

  private async readArray(key: string, kind: 'set' | 'list'): Promise<string[]> {
    const doc = await this.readDoc(key);
    if (!doc || doc.t !== kind) return [];
    return ensureStringArray(doc.v || []);
  }

  private async writeArray(
    key: string,
    kind: 'set' | 'list',
    value: string[]
  ): Promise<void> {
    await this.writeDoc(key, { t: kind, v: value });
  }

  /** 列出所有符合前綴的 key */
  private async listKeys(prefix: string): Promise<string[]> {
    if (this.isBuildPhase) return [];
    const result = await withRetry(() =>
      this.getStore().list({ prefix, limit: 1000, consistency: 'strong' })
    );
    return (result.blobs || []).map((b) => b.key);
  }

  // ---------- 播放记录 ----------
  private prHashKey(user: string) {
    return `u:${user}:pr`;
  }

  async getPlayRecord(
    userName: string,
    key: string
  ): Promise<PlayRecord | null> {
    const hash = await this.readHash(this.prHashKey(userName));
    const val = hash[key];
    return val ? (val as PlayRecord) : null;
  }

  async setPlayRecord(
    userName: string,
    key: string,
    record: PlayRecord
  ): Promise<void> {
    await this.writeHash(this.prHashKey(userName), key, record);
  }

  async getAllPlayRecords(
    userName: string
  ): Promise<Record<string, PlayRecord>> {
    const all = await this.readHash(this.prHashKey(userName));
    const result: Record<string, PlayRecord> = {};
    for (const [field, raw] of Object.entries(all)) {
      if (raw) {
        result[field] = JSON.parse(JSON.stringify(raw)) as PlayRecord;
      }
    }
    return result;
  }

  async deletePlayRecord(userName: string, key: string): Promise<void> {
    await this.deleteHashField(this.prHashKey(userName), key);
  }

  async deleteAllPlayRecords(userName: string): Promise<void> {
    await this.deleteKey(this.prHashKey(userName));
  }

  // ---------- 收藏 ----------
  private favHashKey(user: string) {
    return `u:${user}:fav`;
  }

  async getFavorite(userName: string, key: string): Promise<Favorite | null> {
    const hash = await this.readHash(this.favHashKey(userName));
    const val = hash[key];
    return val ? (val as Favorite) : null;
  }

  async setFavorite(
    userName: string,
    key: string,
    favorite: Favorite
  ): Promise<void> {
    await this.writeHash(this.favHashKey(userName), key, favorite);
  }

  async getAllFavorites(
    userName: string
  ): Promise<Record<string, Favorite>> {
    const all = await this.readHash(this.favHashKey(userName));
    const result: Record<string, Favorite> = {};
    for (const [field, raw] of Object.entries(all)) {
      if (raw) {
        result[field] = JSON.parse(JSON.stringify(raw)) as Favorite;
      }
    }
    return result;
  }

  async deleteFavorite(userName: string, key: string): Promise<void> {
    await this.deleteHashField(this.favHashKey(userName), key);
  }

  async deleteAllFavorites(userName: string): Promise<void> {
    await this.deleteKey(this.favHashKey(userName));
  }

  // ---------- 用户注册 / 登录 ----------
  private userPwdKey(user: string) {
    return `u:${user}:pwd`;
  }

  async registerUser(userName: string, password: string): Promise<void> {
    const hashed = hashPassword(password);
    await this.writeDoc(this.userPwdKey(userName), { t: 'string', v: hashed });
    // 维护用户集合
    const users = await this.readArray(this.usersSetKey(), 'set');
    if (!users.includes(userName)) {
      users.push(userName);
      await this.writeArray(this.usersSetKey(), 'set', users);
    }
  }

  async verifyUser(userName: string, password: string): Promise<boolean> {
    const doc = await this.readDoc(this.userPwdKey(userName));
    if (!doc || doc.t !== 'string') return false;
    const storedStr = ensureString(doc.v);
    const ok = verifyPassword(password, storedStr);
    // 平滑迁移：如果是明文密码且验证通过，自动升级为加盐哈希
    if (ok && !isHashed(storedStr)) {
      await this.writeDoc(this.userPwdKey(userName), {
        t: 'string',
        v: hashPassword(password),
      });
    }
    return ok;
  }

  async checkUserExist(userName: string): Promise<boolean> {
    const doc = await this.readDoc(this.userPwdKey(userName));
    return doc !== null;
  }

  async changePassword(userName: string, newPassword: string): Promise<void> {
    await this.writeDoc(this.userPwdKey(userName), {
      t: 'string',
      v: hashPassword(newPassword),
    });
  }

  async deleteUser(userName: string): Promise<void> {
    // 删除用户密码
    await this.deleteKey(this.userPwdKey(userName));

    // 从用户集合中移除
    const users = await this.readArray(this.usersSetKey(), 'set');
    const idx = users.indexOf(userName);
    if (idx >= 0) {
      users.splice(idx, 1);
      await this.writeArray(this.usersSetKey(), 'set', users);
    }

    // 删除搜索历史
    await this.deleteKey(this.shKey(userName));

    // 删除播放记录
    await this.deleteKey(this.prHashKey(userName));

    // 删除收藏夹
    await this.deleteKey(this.favHashKey(userName));

    // 删除跳过片头片尾配置
    await this.deleteKey(this.skipHashKey(userName));
  }

  // ---------- 搜索历史 ----------
  private shKey(user: string) {
    return `u:${user}:sh`;
  }

  async getSearchHistory(userName: string): Promise<string[]> {
    return this.readArray(this.shKey(userName), 'list');
  }

  async addSearchHistory(userName: string, keyword: string): Promise<void> {
    const key = this.shKey(userName);
    const kw = ensureString(keyword);
    // 先去重
    let list = (await this.readArray(key, 'list')).filter((k) => k !== kw);
    // 插入到最前
    list.unshift(kw);
    // 限制最大长度
    list = list.slice(0, SEARCH_HISTORY_LIMIT);
    await this.writeArray(key, 'list', list);
  }

  async deleteSearchHistory(userName: string, keyword?: string): Promise<void> {
    const key = this.shKey(userName);
    if (keyword) {
      const kw = ensureString(keyword);
      const list = (await this.readArray(key, 'list')).filter((k) => k !== kw);
      await this.writeArray(key, 'list', list);
    } else {
      await this.deleteKey(key);
    }
  }

  // ---------- 获取全部用户 ----------
  private usersSetKey() {
    return 'sys:users';
  }

  async getAllUsers(): Promise<string[]> {
    return this.readArray(this.usersSetKey(), 'set');
  }

  // ---------- 管理员配置 ----------
  private adminConfigKey() {
    return 'admin:config';
  }

  async getAdminConfig(): Promise<AdminConfig | null> {
    const doc = await this.readDoc(this.adminConfigKey());
    if (!doc || doc.t !== 'string') return null;
    try {
      return JSON.parse(doc.v) as AdminConfig;
    } catch (e) {
      console.error('Failed to parse admin config:', e);
      return null;
    }
  }

  async setAdminConfig(config: AdminConfig): Promise<void> {
    await this.writeDoc(this.adminConfigKey(), {
      t: 'string',
      v: JSON.stringify(config),
    });
  }

  // ---------- 跳过片头片尾配置 ----------
  private skipHashKey(user: string) {
    return `u:${user}:skip`;
  }

  private skipField(source: string, id: string) {
    return `${source}+${id}`;
  }

  async getSkipConfig(
    userName: string,
    source: string,
    id: string
  ): Promise<SkipConfig | null> {
    const hash = await this.readHash(this.skipHashKey(userName));
    const val = hash[this.skipField(source, id)];
    return val ? (val as SkipConfig) : null;
  }

  async setSkipConfig(
    userName: string,
    source: string,
    id: string,
    config: SkipConfig
  ): Promise<void> {
    await this.writeHash(
      this.skipHashKey(userName),
      this.skipField(source, id),
      config
    );
  }

  async deleteSkipConfig(
    userName: string,
    source: string,
    id: string
  ): Promise<void> {
    await this.deleteHashField(
      this.skipHashKey(userName),
      this.skipField(source, id)
    );
  }

  async getAllSkipConfigs(
    userName: string
  ): Promise<Record<string, SkipConfig>> {
    const all = await this.readHash(this.skipHashKey(userName));
    const configs: Record<string, SkipConfig> = {};
    for (const [field, raw] of Object.entries(all)) {
      if (raw) {
        configs[field] = JSON.parse(JSON.stringify(raw)) as SkipConfig;
      }
    }
    return configs;
  }

  // ---------- 数据迁移（Blob 版為 no-op） ----------
  // EdgeOne Blob 從一開始就是 Hash 結構，沒有「舊扁平 key」需要遷移。
  // 保留方法以符合 IStorage 介面，避免 DbManager 啟動時報錯。
  async migrateData(): Promise<void> {
    // no-op：Blob 儲存原生就是 hash/list/set 結構
  }

  // ---------- 密码迁移（明文 → 加盐哈希） ----------
  private pwdMigrationKey() {
    return 'sys:migration:pwd_hash_v1';
  }

  async migratePasswords(): Promise<void> {
    const marker = await this.readDoc(this.pwdMigrationKey());
    if (marker && marker.t === 'string' && marker.v === 'done') return;

    console.log('开始密码迁移：明文 → 加盐哈希...');

    try {
      const pwdKeys = await this.listKeys('u:');
      const userPwdKeys = pwdKeys.filter((k) => /^u:.+:pwd$/.test(k));
      let count = 0;

      for (const key of userPwdKeys) {
        const doc = await this.readDoc(key);
        if (!doc || doc.t !== 'string') continue;
        const storedStr = ensureString(doc.v);
        // 跳过已经是哈希格式的
        if (isHashed(storedStr)) continue;
        // 将明文密码转为加盐哈希
        await this.writeDoc(key, { t: 'string', v: hashPassword(storedStr) });
        count++;
      }

      await this.writeDoc(this.pwdMigrationKey(), { t: 'string', v: 'done' });
      console.log(`密码迁移完成，共迁移 ${count} 个用户`);
    } catch (error) {
      console.error('密码迁移失败:', error);
    }
  }

  // ---------- 清空所有数据 ----------
  async clearAllData(): Promise<void> {
    try {
      const allUsers = await this.getAllUsers();
      for (const username of allUsers) {
        await this.deleteUser(username);
      }
      await this.deleteKey(this.adminConfigKey());
      console.log('所有数据已清空');
    } catch (error) {
      console.error('清空数据失败:', error);
      throw new Error('清空数据失败');
    }
  }
}
