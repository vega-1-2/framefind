import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  isPrivateIp,
  isLoopbackAddress,
  validatePublicUrl,
  extractYouTubeId,
  extractMetaFromHtml,
  cleanTitleClues,
  parseModelJson,
  formatTimestamp,
  decodeHtmlEntities,
  buildExternalLinks,
  buildReverseSearchLinks,
  createServer
} from '../server.mjs';

test('isPrivateIp blocks private, loopback, link-local, and multicast ranges', () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('172.16.4.1'), true);
  assert.equal(isPrivateIp('192.168.1.20'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('0.0.0.0'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);

  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('1.1.1.1'), false);
  assert.equal(isPrivateIp('93.184.216.34'), false);
});

test('isLoopbackAddress identifies IPv4 and IPv6 loopback', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.5'), false);
});

test('validatePublicUrl rejects unsafe URLs', async () => {
  await assert.rejects(() => validatePublicUrl('file:///etc/passwd'), /http/);
  await assert.rejects(() => validatePublicUrl('http://127.0.0.1:3000/'), /Local or private/);
  await assert.rejects(() => validatePublicUrl('http://localhost:8080/'), /Local or private/);
  await assert.rejects(() => validatePublicUrl('http://169.254.169.254/latest/meta-data/'), /Private/);
  await assert.rejects(() => validatePublicUrl('https://user:pass@example.com/img.jpg'), /credentials/);
  await assert.rejects(() => validatePublicUrl('not-a-url'), /valid/);

  const ok = await validatePublicUrl('https://93.184.216.34/frame.jpg');
  assert.equal(ok.hostname, '93.184.216.34');
});

test('extractYouTubeId handles standard, short, shorts, and embed URLs', () => {
  assert.equal(extractYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=12'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
});

test('decodeHtmlEntities decodes named and numeric entities', () => {
  assert.equal(decodeHtmlEntities('Tom &amp; Jerry&#39;s &quot;Movie&quot; &#x2014; 2024'), 'Tom & Jerry\'s "Movie" — 2024');
});

test('extractMetaFromHtml parses og tags, relative URLs, and JSON-LD', () => {
  const html = `
    <html><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="Spirited Away &amp; More" />
      <meta content="/posters/spirited.jpg" property="og:image" />
      <meta name="description" content="Classic Studio Ghibli film" />
      <script type="application/ld+json">{"@type":"Movie","name":"Spirited Away","alternateName":"Sen to Chihiro"}</script>
    </head></html>
  `;
  const meta = extractMetaFromHtml(html, 'https://example.com/watch/1');
  assert.equal(meta.title, 'Spirited Away & More');
  assert.equal(meta.imageUrl, 'https://example.com/posters/spirited.jpg');
  assert.equal(meta.description, 'Classic Studio Ghibli film');
  assert.equal(meta.ldJsonHints.length, 1);
  assert.equal(meta.ldJsonHints[0].name, 'Spirited Away');
});

test('cleanTitleClues strips noise tags and generic camera filenames', () => {
  const clues = cleanTitleClues('Frieren.Beyond.Journeys.End.S01E05.1080p.WEB-DL.mp4', 'IMG_20261231_123456.jpg');
  assert.equal(clues[0], 'Frieren Beyond Journeys End');
  assert.ok(!clues.some((c) => /IMG_/i.test(c)));
});

test('parseModelJson parses raw JSON, fenced markdown JSON, and wrapped JSON', () => {
  assert.deepEqual(parseModelJson('{"identified":true,"title":"Inception"}'), { identified: true, title: 'Inception' });
  assert.deepEqual(parseModelJson('Here it is:\n```json\n{"identified":true,"title":"Your Name"}\n```'), { identified: true, title: 'Your Name' });
  assert.deepEqual(parseModelJson('Result -> {"title":"Parasite","confidence":96} done'), { title: 'Parasite', confidence: 96 });
  assert.equal(parseModelJson('not json at all'), null);
});

test('formatTimestamp formats mm:ss and hh:mm:ss', () => {
  assert.equal(formatTimestamp(0), '00:00');
  assert.equal(formatTimestamp(125.9), '02:05');
  assert.equal(formatTimestamp(3723), '01:02:03');
  assert.equal(formatTimestamp(null), '');
});

test('buildExternalLinks and buildReverseSearchLinks generate category-appropriate URLs', () => {
  const animeLinks = buildExternalLinks({ title: 'Frieren', category: 'Anime' });
  assert.ok(animeLinks.some((l) => l.label === 'AniList'));
  assert.ok(animeLinks.some((l) => l.label === 'MyAnimeList'));

  const dramaLinks = buildExternalLinks({ title: 'The Double Life', category: 'Short Drama', platformHint: 'ReelShort' });
  assert.ok(dramaLinks.some((l) => l.label === 'MyDramaList'));
  assert.ok(dramaLinks.some((l) => l.label === 'YouTube'));

  const rev = buildReverseSearchLinks('https://example.com/frame.jpg');
  assert.ok(rev.some((l) => l.label === 'Google Lens' && l.url.includes('uploadbyurl')));
  assert.ok(rev.some((l) => l.label === 'SauceNAO'));
});

test('HTTP server serves static assets, blocks traversal, and handles API validation', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Health endpoint
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.server, 'framefind');
    assert.equal(health.engines.traceMoe, true);
    assert.equal(health.isLoopback, true);

    // Static HTML
    const homeRes = await fetch(`${base}/`);
    assert.equal(homeRes.status, 200);
    const html = await homeRes.text();
    assert.ok(html.includes('Identify any frame.'));

    // Empty /api/analyze payload -> 400
    const badAnalyze = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(badAnalyze.status, 400);

    // SSRF attempt on /api/analyze -> 400
    const ssrfAnalyze = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:9999/secret' })
    });
    assert.equal(ssrfAnalyze.status, 400);

    // Path traversal blocked via raw http request (normalized paths won't bypass resolve check)
    const traversalStatus = await new Promise((resolve, reject) => {
      http.get(`${base}/..%2fserver.mjs`, (r) => {
        r.resume();
        resolve(r.statusCode);
      }).on('error', reject);
    });
    assert.ok(traversalStatus === 403 || traversalStatus === 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
