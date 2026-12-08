/**
 * hls-ad-filter 的回歸測試。
 *
 * 測試用的 playlist 片段是從真實來源實際抓下來的結構（已去除內容、只留結構），
 * 涵蓋：
 *  - 有廣告（獨立目錄 + 獨立時間軸）→ 必須刪掉，且 EXTINF 加總要等於實際時間軸
 *  - 沒有廣告 → 一個 segment 都不能少
 *  - 鏡像 CDN（同一支片子換主機）→ 不能誤殺
 *  - 大量小 group（zuida 那種 427 組）→ 不能誤殺
 */

import { filterHlsAds, rewriteMasterVariants } from '../hls-ad-filter';

const BASE = 'https://cdn.example.com/20261124/movieA/2032kb/hls/index.m3u8';

/** 產生一個「正片 + 廣告群組」的 playlist */
function makePlaylist(opts: {
  contentSegments: number;
  adSegments: number;
  adDir?: string;
  contentDir?: string;
  adExtinf?: number;
  contentExtinf?: number;
  adRelative?: boolean;
}): string {
  const contentDir = opts.contentDir ?? '/20261124/movieA/2032kb/hls';
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MEDIA-SEQUENCE:0',
  ];
  for (let i = 0; i < opts.contentSegments; i++) {
    lines.push(`#EXTINF:${opts.contentExtinf ?? 2},`);
    lines.push(`https://cdn.example.com${contentDir}/seg${i}.ts`);
  }
  if (opts.adSegments > 0) {
    lines.push('#EXT-X-DISCONTINUITY');
    lines.push('#EXT-X-KEY:METHOD=NONE');
    for (let i = 0; i < opts.adSegments; i++) {
      lines.push(`#EXTINF:${opts.adExtinf ?? 3},`);
      lines.push(
        opts.adRelative
          ? `${opts.adDir}/ad${i}.ts`
          : `https://cdn.example.com${opts.adDir}/ad${i}.ts`
      );
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < opts.contentSegments; i++) {
      lines.push(`#EXTINF:${opts.contentExtinf ?? 2},`);
      lines.push(`https://cdn.example.com${contentDir}/post${i}.ts`);
    }
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n');
}

function extinfSum(content: string): number {
  return content
    .split('\n')
    .filter((l) => l.startsWith('#EXTINF:'))
    .reduce((acc, l) => acc + parseFloat(l.slice(8).split(',')[0]), 0);
}

function countSegments(content: string): number {
  return content.split('\n').filter((l) => l.startsWith('#EXTINF:')).length;
}

describe('filterHlsAds', () => {
  it('刪掉獨立目錄的廣告群組', () => {
    const playlist = makePlaylist({
      contentSegments: 100,
      adSegments: 6,
      adDir: '/20261119/adAsset/10069kb/hls',
    });
    const result = filterHlsAds(playlist, { baseUrl: BASE });

    expect(result.removedGroups).toBe(1);
    expect(result.removedSegments).toBe(6);
    expect(result.removedDuration).toBeCloseTo(18, 5);
    // 廣告的 18 秒不該留在時間軸裡
    expect(extinfSum(result.content)).toBeCloseTo(400, 5);
    expect(countSegments(result.content)).toBe(200);
  });

  it('相對 URI 的廣告群組也要能刪（來源常混用絕對/相對）', () => {
    const playlist = makePlaylist({
      contentSegments: 100,
      adSegments: 6,
      adDir: '/20261119/adAsset/10069kb/hls',
      adRelative: true,
    });
    const result = filterHlsAds(playlist, { baseUrl: BASE });

    expect(result.removedGroups).toBe(1);
    expect(result.removedSegments).toBe(6);
    expect(countSegments(result.content)).toBe(200);
  });

  it('同時清掉伴隨廣告的 DISCONTINUITY 與 KEY:METHOD=NONE', () => {
    const playlist = makePlaylist({
      contentSegments: 50,
      adSegments: 6,
      adDir: '/20261119/adAsset/10069kb/hls',
    });
    const result = filterHlsAds(playlist, { baseUrl: BASE });

    // 原本：廣告前後各一個 DISCONTINUITY + 一個 KEY:NONE
    expect(result.content).not.toContain('#EXT-X-DISCONTINUITY');
    expect(result.content).not.toContain('METHOD=NONE');
    // 結構性標頭要留著
    expect(result.content).toContain('#EXTM3U');
    expect(result.content).toContain('#EXT-X-ENDLIST');
  });

  it('沒有廣告時一個 segment 都不能少', () => {
    const playlist = makePlaylist({ contentSegments: 200, adSegments: 0 });
    const result = filterHlsAds(playlist, { baseUrl: BASE });

    expect(result.removedGroups).toBe(0);
    expect(result.removedSegments).toBe(0);
    expect(countSegments(result.content)).toBe(200);
    expect(extinfSum(result.content)).toBeCloseTo(400, 5);
  });

  it('鏡像 CDN（同一支片子換主機）不能誤殺', () => {
    // 主目錄 /202612/07/asset/video/2000k_1080/hls
    // 鏡像   /yyv15/202612/07/asset/video/2000k_1080/hls（路徑較長但同內容）
    const lines: string[] = ['#EXTM3U'];
    for (let i = 0; i < 40; i++) {
      lines.push('#EXTINF:2,');
      lines.push('https://a.example.com/202612/07/asset/video/2000k_1080/hls/s.ts');
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 3; i++) {
      lines.push('#EXTINF:2,');
      lines.push('https://b.example.com/yyv15/202612/07/asset/video/2000k_1080/hls/m.ts');
    }
    lines.push('#EXT-X-ENDLIST');

    const result = filterHlsAds(lines.join('\n'), {
      baseUrl: 'https://a.example.com/202612/07/asset/video/2000k_1080/hls/index.m3u8',
    });
    expect(result.removedGroups).toBe(0);
    expect(countSegments(result.content)).toBe(43);
  });

  it('大量碎片 group（每組只有幾段）不能誤殺', () => {
    // zuida.xyz 實測：427 組、每組 1~18 段，但全部同一目錄 → 不是廣告
    const lines: string[] = ['#EXTM3U'];
    for (let g = 0; g < 60; g++) {
      if (g > 0) lines.push('#EXT-X-DISCONTINUITY');
      for (let i = 0; i < 5; i++) {
        lines.push('#EXTINF:2,');
        lines.push(`https://a.example.com/202612/07/asset/video/2000k_1080/hls/g${g}_${i}.ts`);
      }
    }
    lines.push('#EXT-X-ENDLIST');

    const result = filterHlsAds(lines.join('\n'), {
      baseUrl: 'https://a.example.com/202612/07/asset/video/2000k_1080/hls/index.m3u8',
    });
    expect(result.removedGroups).toBe(0);
    expect(countSegments(result.content)).toBe(300);
  });

  it('群組內混合不同目錄時不動它', () => {
    const lines: string[] = ['#EXTM3U'];
    for (let i = 0; i < 50; i++) {
      lines.push('#EXTINF:2,');
      lines.push(`https://a.example.com/202612/07/asset/video/2000k_1080/hls/s${i}.ts`);
    }
    lines.push('#EXT-X-DISCONTINUITY');
    for (let i = 0; i < 6; i++) {
      lines.push('#EXTINF:3,');
      const dir = i % 2 === 0 ? '/other/2026/x/hls' : '/20261119/ad/hls';
      lines.push(`https://a.example.com${dir}/m${i}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');

    const result = filterHlsAds(lines.join('\n'), {
      baseUrl: 'https://a.example.com/202612/07/asset/video/2000k_1080/hls/index.m3u8',
    });
    expect(result.removedGroups).toBe(0);
    expect(countSegments(result.content)).toBe(56);
  });

  it('太長的群組不是廣告（> 12 段或 > 120 秒）', () => {
    const long = makePlaylist({
      contentSegments: 50,
      adSegments: 20,
      adDir: '/20261119/adAsset/10069kb/hls',
    });
    expect(filterHlsAds(long, { baseUrl: BASE }).removedGroups).toBe(0);

    const tooLong = makePlaylist({
      contentSegments: 50,
      adSegments: 6,
      adExtinf: 30,
      adDir: '/20261119/adAsset/10069kb/hls',
    });
    expect(filterHlsAds(tooLong, { baseUrl: BASE }).removedGroups).toBe(0);
  });

  it('次要目錄佔全片太多時不動它（避免把整條線砍掉）', () => {
    // 同一個次要目錄散在 3 個短群組裡，合計 18 段，但全片只有 40 段
    // → 佔比 45% > 25%，代表它比較像正片的一部分而不是廣告
    const lines: string[] = ['#EXTM3U'];
    for (let i = 0; i < 22; i++) {
      lines.push('#EXTINF:2,');
      lines.push(`https://cdn.example.com/20261124/movieA/2032kb/hls/s${i}.ts`);
    }
    for (let g = 0; g < 3; g++) {
      lines.push('#EXT-X-DISCONTINUITY');
      for (let i = 0; i < 6; i++) {
        lines.push('#EXTINF:3,');
        lines.push(`https://cdn.example.com/20261119/adAsset/10069kb/hls/g${g}_${i}.ts`);
      }
    }
    lines.push('#EXT-X-ENDLIST');

    const result = filterHlsAds(lines.join('\n'), { baseUrl: BASE });
    expect(result.removedGroups).toBe(0);
    expect(countSegments(result.content)).toBe(40);
  });

  it('沒有 baseUrl 時原樣返回', () => {
    const playlist = makePlaylist({ contentSegments: 10, adSegments: 6, adDir: '/a/hls' });
    const result = filterHlsAds(playlist, {});
    expect(result.content).toBe(playlist);
    expect(result.removedSegments).toBe(0);
  });

  it('把相對 segment URI 改寫成絕對網址', () => {
    const playlist = [
      '#EXTM3U',
      '#EXTINF:2,',
      'seg0.ts',
      '#EXTINF:2,',
      '/abs/seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const result = filterHlsAds(playlist, { baseUrl: BASE });
    expect(result.content).toContain('https://cdn.example.com/20261124/movieA/2032kb/hls/seg0.ts');
    expect(result.content).toContain('https://cdn.example.com/abs/seg1.ts');
  });

  it('key 與 map 的 URI 也可以導到自己的 key 代理', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.key",IV=0x0',
      '#EXTINF:2,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const result = filterHlsAds(playlist, {
      baseUrl: BASE,
      keyProxyPrefix: '/api/proxy/adfree/key',
    });
    expect(result.content).toContain(
      'URI="/api/proxy/adfree/key?url=https%3A%2F%2Fcdn.example.com%2F20261124%2FmovieA%2F2032kb%2Fhls%2Fkey.key"'
    );
  });
});

describe('rewriteMasterVariants', () => {
  it('master playlist 的 variant URI 改導回自己的代理', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=2032000,RESOLUTION=1920x1080',
      '/20261124/movieA/2032kb/hls/index.m3u8',
      '',
    ].join('\n');
    const out = rewriteMasterVariants(
      master,
      'https://bfikuncdn.com/20261124/movieA/index.m3u8',
      '/api/proxy/adfree/m3u8'
    );
    expect(out).toContain(
      '/api/proxy/adfree/m3u8?url=https%3A%2F%2Fbfikuncdn.com%2F20261124%2FmovieA%2F2032kb%2Fhls%2Findex.m3u8'
    );
  });
});
