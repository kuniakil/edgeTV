/* eslint-disable no-console,@typescript-eslint/no-explicit-any */

import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * AES key 代理。
 *
 * 某些來源的 key 檔需要「非空 UA」才回 200（實測：無 UA → 403），
 * 而外部播放器（Selene）送出的 UA 不一定符合 → 由本機帶固定 UA 取回再轉發。
 *
 * key 只有 16 bytes，流量與 CPU 負擔都可忽略。
 */

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get('url');
  const ua = searchParams.get('ua') || DEFAULT_UA;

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

  try {
    const upstream = await fetch(upstreamUrl.toString(), {
      cache: 'no-cache',
      redirect: 'follow',
      headers: { 'User-Agent': ua },
    });

    if (!upstream.ok) {
      return NextResponse.json(
        { error: upstream.statusText || 'Upstream error' },
        { status: upstream.status }
      );
    }

    const data = await upstream.arrayBuffer();
    const headers = new Headers();
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Content-Length', String(data.byteLength));
    headers.set('Cache-Control', 'public, max-age=3600');

    return new Response(data, { status: 200, headers });
  } catch (error) {
    return NextResponse.json({ error: 'Failed to fetch key' }, { status: 500 });
  }
}
