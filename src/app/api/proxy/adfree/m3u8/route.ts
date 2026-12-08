/* eslint-disable no-console,@typescript-eslint/no-explicit-any */

import { NextResponse } from 'next/server';

import { filterHlsAds, rewriteMasterVariants } from '@/lib/hls-ad-filter';

export const runtime = 'nodejs';

/**
 * 去廣告的 m3u8 代理。
 *
 * 給「外部播放器」（如 Selene）用：把 M3U8 代理 URL 設成
 *   https://<host>/api/proxy/adfree/m3u8?url=
 * 播放器就會把原始 m3u8 網址接在後面送進來。
 *
 * 這條 route 做三件事：
 *  1. 抓上游 m3u8（帶 UA，來源多半需要特定 UA）；
 *  2. **結構化去廣告** —— 刪掉來源端 pre-bake 的廣告群組（獨立目錄 + 獨立時間軸），
 *     順便把該群的 #EXTINF / #EXT-X-DISCONTINUITY / #EXT-X-KEY:METHOD=NONE 一起清掉，
 *     讓 EXTINF 加總重新對上實際媒體時間軸（否則播完廣告後會跳不回去）；
 *  3. 把 segment / key 的 URI 改寫成**上游絕對網址** → 影片流量不經過本機。
 *
 * master playlist（多清晰度）的 variant URI 會改導回本 route，
 * 這樣每個清晰度層都會各自被去廣告。
 *
 * 為什麼不用「相對路徑 + /api/proxy/segment」？
 *  - 那會讓所有影片流量（一部電視劇上千個 segment）都打到 Worker，
 *    Workers Free 每請求 CPU 硬牆只有 10ms，串流本身還會被算 CPU；
 *  - 外部播放器（Selene 用 Awesome Video Player / media_kit）拿到的是
 *    「別台主機的相對路徑」也解析不到 → 必須是絕對網址。
 */

/** 預設 UA：來源 CDN 大多接受瀏覽器 UA */
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** 允許覆寫 UA（部分來源需要特定 UA） */
function resolveUa(request: Request): string {
  const url = new URL(request.url);
  return url.searchParams.get('ua') || DEFAULT_UA;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get('url');

  if (!target) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
  }

  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(target);
  } catch {
    return NextResponse.json({ error: 'Invalid url' }, { status: 400 });
  }
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    return NextResponse.json({ error: 'Unsupported protocol' }, { status: 400 });
  }

  const ua = resolveUa(request);
  const selfProxy = '/api/proxy/adfree/m3u8';
  const keyProxy = '/api/proxy/adfree/key';

  try {
    const upstream = await fetch(upstreamUrl.toString(), {
      cache: 'no-cache',
      redirect: 'follow',
      headers: {
        'User-Agent': ua,
        Accept: '*/*',
      },
    });

    if (!upstream.ok) {
      return NextResponse.json(
        { error: upstream.statusText || 'Upstream error' },
        { status: upstream.status }
      );
    }

    const contentType = upstream.headers.get('content-type') || '';
    const body = await upstream.text();

    // 不是 m3u8（例如來源回 HTML 錯誤頁）→ 原樣轉發，不做解析
    if (
      !contentType.toLowerCase().includes('mpegurl') &&
      !contentType.toLowerCase().includes('octet-stream') &&
      !body.trimStart().startsWith('#EXTM3U')
    ) {
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType || 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    // 最終 URL（經過轉址後）才是相對 URI 的解析基準
    const baseUrl = upstream.url || upstreamUrl.toString();

    // master playlist：variant URI 改導回本 route，讓每層都走去廣告
    const isMaster = /^#EXT-X-STREAM-INF:/m.test(body);
    const content = isMaster
      ? rewriteMasterVariants(body, baseUrl, selfProxy)
      : filterHlsAds(body, { baseUrl, keyProxyPrefix: keyProxy }).content;

    const headers = new Headers();
    headers.set('Content-Type', 'application/vnd.apple.mpegurl');
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Range, Origin, Accept');
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range');
    // m3u8 是靜態的（VOD），但來源偶爾會換 → 短快取即可
    headers.set('Cache-Control', 'public, max-age=300');

    return new Response(content, { status: 200, headers });
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch m3u8' }, { status: 500 });
  }
}
