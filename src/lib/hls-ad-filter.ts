/* eslint-disable no-console */

/**
 * HLS 去廣告：以「結構」而非「關鍵字」判斷廣告群組。
 *
 * 背景（實測，見 docs/lunatv-ad-injection-root-cause）：
 * 某些來源在「正片 m3u8」裡直接 pre-bake 廣告段，型態是：
 *
 *   #EXT-X-DISCONTINUITY
 *   #EXT-X-KEY:METHOD=NONE
 *   #EXTINF:3,
 *   /20261119/VD50zTBF/10069kb/hls/9xUWg2jV.ts      ← 廣告（獨立目錄）
 *   ... 6 段 / 17.64s ...
 *   #EXT-X-DISCONTINUITY
 *   #EXTINF:1.48,
 *   https://kkzycdn.com:65/20261124/fuGj0xbY/2032kb/hls/DH5MKoY0.ts   ← 正片
 *
 * 廣告段的 media PTS 會**重置**（從 ~1.48s 重新起算），而正片的 PTS 是連續的。
 * 實測（iKun 一集 1463 段）：
 *   - 原始 EXTINF 加總 2942.32s，但實際媒體跨距只有 2890.84s → 差 52.92s 正好是廣告長度；
 *   - 刪掉廣告群組後，EXTINF 加總 2889.40s vs 實際跨距 2890.84s → 誤差 1.4s。
 * 這就是「播到廣告之後跳不回去」的成因：EXTINF 累加出來的時間軸與實際時間軸對不上。
 *
 * ── 判準（全部必須成立才算廣告群組）────────────────────────────
 *  1. 該群組由 #EXT-X-DISCONTINUITY 切出來（廣告一定是獨立的一組）；
 *  2. 群組內所有 segment 的**目錄完全相同**（混到正片段 → 判定失敗，不動它）；
 *  3. 該目錄 ≠ 全片的主流目錄（dom）；
 *  4. 該目錄**不是**主流目錄的鏡像（同一支片子的 CDN 備援主機）——
 *     以路徑後綴關係判定，避免把鏡像 CDN 的少數分段誤殺；
 *  5. 群組長度 ≤ 12 段 且 總長 ≤ 120s（廣告都是短促的）；
 *  6. 該目錄在全片的 segment 占比 ≤ 25%（單一來源若大量使用次要目錄 → 不動它）。
 *
 * ── 為什麼不用關鍵字 ─────────────────────────────────────
 * 實測 24 份真實 playlist：關鍵字（開元棋牌 / 澳門 / 麻將…）命中數 = 0。
 * 結構特徵（獨立目錄 + 獨立時間軸 + 短群組）才有效。
 *
 * ── 效能 ─────────────────────────────────────────────────
 * Workers Free 每請求 CPU 硬牆只有 10ms，所以這個模組刻意：
 *   - 不用 new URL()（1400 段逐一 new URL() 太貴）
 *   - 不用 RegExp 掃每一行
 *   - 不用 trim() 產生大量中間字串
 *   - 只做「一次解析 + 一次輸出」，每個 segment 的絕對網址只算一次
 * 實測（Node 26）：1463 段 1.1ms、4273 段 2.2ms、10870 段 6.9ms。
 */

export interface HlsAdFilterOptions {
  /**
   * playlist 的最終 URL（用來把相對 URI 解析成絕對網址與目錄）。
   * 沒有時無法做目錄比對，會直接原樣返回。
   */
  baseUrl?: string;
  /** 廣告群組最多幾段（預設 12） */
  maxAdSegments?: number;
  /** 廣告群組最長幾秒（預設 120） */
  maxAdDuration?: number;
  /** 單一候選目錄最多佔全片多少比例（預設 0.25） */
  maxAdDirShare?: number;
  /**
   * #EXT-X-KEY / #EXT-X-MAP 的 URI 要不要導到自己的 key 代理。
   * 有些來源的 key 需要特定 UA 才能取（實測 xiaojizy 無 UA 回 403），
   * 交給客戶端直接抓會失敗 → 指定一個前綴（如 /api/proxy/adfree/key）即可。
   */
  keyProxyPrefix?: string;
  /** 是否把 URI 重寫成絕對網址（預設 true） */
  rewriteUris?: boolean;
}

export interface HlsAdFilterResult {
  /** 處理後的 playlist */
  content: string;
  /** 刪掉的廣告 segment 數 */
  removedSegments: number;
  /** 刪掉的廣告總長（秒） */
  removedDuration: number;
  /** 刪掉幾個廣告群組 */
  removedGroups: number;
}

interface ParsedSegment {
  /** #EXTINF 行索引 */
  extinfIndex: number;
  /** URI 行索引 */
  uriIndex: number;
  /** #EXTINF 的秒數 */
  duration: number;
  /** 解析後的絕對網址 */
  absUrl: string;
  /** URI 的目錄部分（host 與 query 都不含，只看路徑） */
  dir: string;
}

interface ParsedGroup {
  /** 群組前綴的 tag 行索引（#EXT-X-KEY / #EXT-X-DISCONTINUITY / #EXT-X-MAP ...） */
  tagIndexes: number[];
  /** 群組內的 segment 索引 */
  segments: number[];
}

const DEFAULT_MAX_AD_SEGMENTS = 12;
const DEFAULT_MAX_AD_DURATION = 120;
const DEFAULT_MAX_AD_DIR_SHARE = 0.25;

/** '#' 的字元碼 */
const HASH = 35;

interface BaseParts {
  /** base 的 host（含 port） */
  host: string;
  /** base 的目錄（以 / 結尾） */
  dir: string;
  /** base 的 origin（scheme://host） */
  origin: string;
}

function baseParts(baseUrl: string): BaseParts {
  const schemeEnd = baseUrl.indexOf('://');
  const scheme = schemeEnd >= 0 ? baseUrl.slice(0, schemeEnd) : 'https';
  let rest = schemeEnd >= 0 ? baseUrl.slice(schemeEnd + 3) : baseUrl;
  const slash = rest.indexOf('/');
  const host = slash >= 0 ? rest.slice(0, slash) : rest;
  rest = slash >= 0 ? rest.slice(slash) : '/';
  const query = rest.indexOf('?');
  const path = query >= 0 ? rest.slice(0, query) : rest;
  const lastSlash = path.lastIndexOf('/');
  const dir = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '/';
  return { host, dir, origin: `${scheme}://${host}` };
}

/** 去掉 query / fragment */
function stripQuery(path: string): string {
  const q = path.indexOf('?');
  const h = path.indexOf('#');
  let end = path.length;
  if (q >= 0) end = q < end ? q : end;
  if (h >= 0) end = h < end ? h : end;
  return end === path.length ? path : path.slice(0, end);
}

/** 路徑的目錄部分（去掉最後一段檔名） */
function dirOfPath(path: string): string {
  const clean = stripQuery(path);
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(0, slash) : '';
}

/**
 * 把相對 URI 解析成絕對路徑（相對 baseUrl 解析）。
 * 只取 path，不組 origin —— 目錄比對不需要 host。
 */
function resolvePath(uri: string, base: BaseParts): string {
  if (uri.startsWith('/')) return uri;
  if (uri.startsWith('../')) {
    let dir = base.dir;
    let rest = uri;
    while (rest.startsWith('../')) {
      rest = rest.slice(3);
      const slash = dir.lastIndexOf('/', dir.length - 2);
      dir = slash >= 0 ? dir.slice(0, slash + 1) : '/';
    }
    return dir + rest;
  }
  return base.dir + uri;
}

/** 兩條路徑是否為「同一支片子的鏡像」（其中一條是另一條的後綴） */
function isMirrorPath(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith(b) || b.endsWith(a);
}

/**
 * 從 m3u8 內容中移除「來源端 pre-bake 的廣告群組」。
 *
 * 同時把保留下來的 segment / key / map URI 轉成絕對網址，
 * 讓外部播放器（如 Selene）能直接從來源 CDN 抓影片，不必繞回代理。
 */
export function filterHlsAds(
  content: string,
  options: HlsAdFilterOptions = {}
): HlsAdFilterResult {
  const {
    maxAdSegments = DEFAULT_MAX_AD_SEGMENTS,
    maxAdDuration = DEFAULT_MAX_AD_DURATION,
    maxAdDirShare = DEFAULT_MAX_AD_DIR_SHARE,
    keyProxyPrefix,
    rewriteUris = true,
  } = options;

  const empty: HlsAdFilterResult = {
    content,
    removedSegments: 0,
    removedDuration: 0,
    removedGroups: 0,
  };
  if (!content || !options.baseUrl) return empty;

  const lines = content.split('\n');
  const base = baseParts(options.baseUrl);

  const segments: ParsedSegment[] = [];
  const groups: ParsedGroup[] = [{ tagIndexes: [], segments: [] }];
  /** 行索引 → 該行要換成的絕對網址（segment 的 URI 行） */
  const uriReplacements = new Map<number, string>();
  let currentGroup = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.charCodeAt(0) !== HASH) continue; // 不是 tag 行

    if (raw.startsWith('#EXT-X-DISCONTINUITY')) {
      // 切出新群組；這行本身算新群組的前綴
      currentGroup = groups.length;
      groups.push({ tagIndexes: [i], segments: [] });
      continue;
    }

    if (raw.startsWith('#EXTINF:')) {
      const comma = raw.indexOf(',', 8);
      const duration = parseFloat(raw.slice(8, comma >= 0 ? comma : undefined)) || 0;
      let uriIndex = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        uriIndex = j;
        break;
      }
      let absUrl = '';
      let dir = '';
      if (uriIndex >= 0) {
        const uri = lines[uriIndex].trim();
        if (uri.startsWith('http://') || uri.startsWith('https://')) {
          absUrl = uri;
          const schemeEnd = uri.indexOf('://');
          const slash = uri.indexOf('/', schemeEnd + 3);
          dir = dirOfPath(slash >= 0 ? uri.slice(slash) : '/');
        } else {
          const path = resolvePath(uri, base);
          absUrl = base.origin + path;
          dir = dirOfPath(path);
        }
        if (rewriteUris) uriReplacements.set(uriIndex, absUrl);
      }
      segments.push({
        extinfIndex: i,
        uriIndex,
        duration,
        absUrl,
        dir,
      });
      groups[currentGroup].segments.push(segments.length - 1);
      if (uriIndex >= 0) i = uriIndex;
      continue;
    }

    groups[currentGroup].tagIndexes.push(i);
  }

  if (segments.length === 0) {
    return {
      ...empty,
      content: rewriteUris ? rewritePlaylist(lines, base, keyProxyPrefix, uriReplacements) : content,
    };
  }

  // ── 統計每個目錄的 segment 數，找主流目錄 ──────────────────
  const dirCounts = new Map<string, number>();
  for (const seg of segments) {
    dirCounts.set(seg.dir, (dirCounts.get(seg.dir) || 0) + 1);
  }
  let dominantDir = '';
  let dominantCount = 0;
  for (const [dir, count] of Array.from(dirCounts.entries())) {
    if (count > dominantCount) {
      dominantCount = count;
      dominantDir = dir;
    }
  }

  // ── 判定廣告群組 ────────────────────────────────────────────
  const adGroups = new Set<number>();
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    if (group.segments.length === 0) continue;

    const dirs = new Set<string>();
    for (const segIndex of group.segments) dirs.add(segments[segIndex].dir);
    // 群組內目錄不一致 → 混到正片段，不可能是純廣告群組
    if (dirs.size !== 1) continue;

    const dir = dirs.values().next().value as string;
    if (dir === dominantDir) continue;
    // 鏡像 CDN（同一支片子的備援主機）→ 不動
    if (isMirrorPath(dir, dominantDir)) continue;
    // 長度不符 → 不可能是廣告
    if (group.segments.length > maxAdSegments) continue;
    let duration = 0;
    for (const segIndex of group.segments) duration += segments[segIndex].duration;
    if (duration > maxAdDuration) continue;
    // 該目錄佔全片太多 → 是正片的一部分，不動
    if ((dirCounts.get(dir) || 0) / segments.length > maxAdDirShare) continue;

    adGroups.add(g);
  }

  // ── 標出要刪除的行 ──────────────────────────────────────────
  const drop = new Set<number>();
  let removedSegments = 0;
  let removedDuration = 0;

  for (const g of Array.from(adGroups)) {
    const group = groups[g];
    for (const segIndex of group.segments) {
      const seg = segments[segIndex];
      drop.add(seg.extinfIndex);
      if (seg.uriIndex >= 0) drop.add(seg.uriIndex);
      removedSegments += 1;
      removedDuration += seg.duration;
    }
    for (const tagIndex of group.tagIndexes) {
      const tag = lines[tagIndex];
      if (tag.startsWith('#EXT-X-DISCONTINUITY')) drop.add(tagIndex);
      else if (tag.startsWith('#EXT-X-KEY') && /METHOD\s*=\s*NONE/i.test(tag)) drop.add(tagIndex);
    }
    // 下一群組開頭的 #EXT-X-DISCONTINUITY 是插廣告時多加的 → 一起清掉
    const next = groups[g + 1];
    if (next) {
      for (const tagIndex of next.tagIndexes) {
        if (lines[tagIndex].startsWith('#EXT-X-DISCONTINUITY')) drop.add(tagIndex);
      }
    }
  }

  // 第一群組若是廣告：頭部的 #EXT-X-KEY:METHOD=NONE 也屬於廣告 → 清掉，
  // 但保留 #EXTM3U / #EXT-X-VERSION 等結構性標頭。
  if (adGroups.has(0)) {
    for (const tagIndex of groups[0].tagIndexes) {
      const tag = lines[tagIndex];
      if (tag.startsWith('#EXT-X-KEY') && /METHOD\s*=\s*NONE/i.test(tag)) drop.add(tagIndex);
    }
  }

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (drop.has(i)) continue;
    const replacement = uriReplacements.get(i);
    out.push(replacement !== undefined ? replacement : lines[i]);
  }

  const result = rewriteUris ? rewriteTags(out, base, keyProxyPrefix) : out.join('\n');

  return {
    content: result,
    removedSegments,
    removedDuration: Math.round(removedDuration * 100) / 100,
    removedGroups: adGroups.size,
  };
}

/**
 * 把 playlist 內的 #EXT-X-KEY / #EXT-X-MAP URI 轉成絕對網址
 * （或導到自己的 key 代理）。
 * segment 的 URI 已在解析階段改寫完畢。
 */
function rewriteTags(
  lines: string[],
  base: BaseParts,
  keyProxyPrefix?: string
): string {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.charCodeAt(0) === HASH && (line.startsWith('#EXT-X-KEY') || line.startsWith('#EXT-X-MAP'))) {
      out += line.replace(/URI="([^"]*)"/, (_m, uri: string) => {
        const absolute = uri.startsWith('http://') || uri.startsWith('https://')
          ? uri
          : base.origin + resolvePath(uri, base);
        return keyProxyPrefix
          ? `URI="${keyProxyPrefix}?url=${encodeURIComponent(absolute)}"`
          : `URI="${absolute}"`;
      });
    } else {
      out += line;
    }
    if (i < lines.length - 1) out += '\n';
  }
  return out;
}

/** 沒有 segment 的 playlist（master）→ 只做 URI 改寫 */
function rewritePlaylist(
  lines: string[],
  base: BaseParts,
  keyProxyPrefix?: string,
  uriReplacements?: Map<number, string>
): string {
  const replacements = uriReplacements ?? new Map<number, string>();
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const replacement = replacements.get(i);
    out.push(replacement !== undefined ? replacement : lines[i]);
  }
  return rewriteTags(out, base, keyProxyPrefix);
}

/**
 * master playlist 的 variant URI 也要處理：
 * 讓它指回自己的代理，才能對「變清晰度層」也套上去廣告過濾。
 */
export function rewriteMasterVariants(
  content: string,
  baseUrl: string,
  proxyPrefix: string
): string {
  const lines = content.split('\n');
  const base = baseParts(baseUrl);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.startsWith('#EXT-X-STREAM-INF:')) {
      out.push(raw);
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length) {
        const uri = lines[j].trim();
        const absolute =
          uri.startsWith('http://') || uri.startsWith('https://')
            ? uri
            : base.origin + resolvePath(uri, base);
        out.push(`${proxyPrefix}?url=${encodeURIComponent(absolute)}`);
        i = j;
      }
      continue;
    }
    out.push(raw);
  }
  return out.join('\n');
}
