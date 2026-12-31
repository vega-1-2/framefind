import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENV_PATH = path.join(__dirname, '.env');

const MAX_JSON_BODY_BYTES = 18 * 1024 * 1024; // 18 MB for high-res base64 frames
const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB
const MAX_REMOTE_HTML_BYTES = 1.5 * 1024 * 1024; // 1.5 MB
const FETCH_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 FrameFind/1.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json'
};

const ALLOWED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GEMINI_ENABLE_GROUNDING',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'TMDB_API_KEY',
  'TRACE_MOE_KEY'
]);

const metadataCache = new Map();
const METADATA_CACHE_TTL_MS = 15 * 60 * 1000;
const METADATA_CACHE_MAX = 120;

export function loadEnvFile(filePath = ENV_PATH) {
  if (!fs.existsSync(filePath)) return;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      let val = line.slice(eqIndex + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable .env files rather than crashing startup.
  }
}

function saveEnvValues(updates, filePath = ENV_PATH) {
  const existing = new Map();
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        existing.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!ALLOWED_ENV_KEYS.has(key)) continue;
    const sanitized = String(value ?? '').replace(/[\r\n\0]/g, '').trim();
    if (sanitized === '') {
      existing.delete(key);
      delete process.env[key];
    } else {
      existing.set(key, sanitized);
      process.env[key] = sanitized;
    }
  }

  const lines = [
    '# FrameFind local configuration (gitignored — do not commit)',
    ...Array.from(existing.entries()).map(([k, v]) => `${k}=${v}`)
  ];
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, { mode: 0o600 });
}

export function isLoopbackAddress(remoteAddress = '') {
  const addr = String(remoteAddress).trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function isPrivateIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (version === 6) {
    const normalized = ip.toLowerCase();
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIp(normalized.slice(7));
    }
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // link-local
    }
    if (normalized.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

export async function validatePublicUrl(rawUrl, { allowLoopback = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Please enter a valid http:// or https:// link.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// links are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Links containing embedded credentials are not allowed.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('Invalid URL hostname.');

  const isLocalName = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '::1';
  if (isLocalName) {
    if (allowLoopback) return parsed;
    throw new Error('Local or private network addresses cannot be fetched.');
  }
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Private network addresses cannot be fetched.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname) && !(allowLoopback && (hostname === '127.0.0.1' || hostname === '::1'))) {
      throw new Error('Private or reserved IP addresses cannot be fetched.');
    }
    return parsed;
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records.length) {
    throw new Error('Could not resolve that domain name.');
  }
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new Error('That domain resolves to a private network address and cannot be fetched.');
    }
  }
  return parsed;
}

async function readResponseWithLimit(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`Remote file exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1)} MB safety limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function safeFetch(rawUrl, { maxBytes = MAX_REMOTE_HTML_BYTES, timeoutMs = 10000, accept = '*/*', allowLoopback = false } = {}) {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= 4; hop++) {
    const valid = await validatePublicUrl(currentUrl, { allowLoopback });
    const response = await fetch(valid.href, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': FETCH_USER_AGENT,
        Accept: accept,
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      currentUrl = new URL(response.headers.get('location'), valid.href).href;
      continue;
    }

    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > maxBytes) {
      throw new Error(`Remote file exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1)} MB safety limit.`);
    }

    const buffer = await readResponseWithLimit(response, maxBytes);
    return {
      ok: response.ok,
      status: response.status,
      url: valid.href,
      contentType: (response.headers.get('content-type') || '').toLowerCase(),
      buffer
    };
  }
  throw new Error('Too many redirects while fetching that link.');
}

export function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return /^[a-zA-Z0-9_-]{11}$/.test(id || '') ? id : null;
    }
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      if (u.pathname === '/watch') {
        const id = u.searchParams.get('v');
        return /^[a-zA-Z0-9_-]{11}$/.test(id || '') ? id : null;
      }
      const match = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
      if (match) return match[1];
    }
  } catch {
    return null;
  }
  return null;
}

function getMetaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return decodeHtmlEntities(m[1]);
  }
  return '';
}

export function extractMetaFromHtml(html, baseUrl) {
  const resolveUrl = (maybeUrl) => {
    if (!maybeUrl) return '';
    try {
      return new URL(decodeHtmlEntities(maybeUrl), baseUrl).href;
    } catch {
      return '';
    }
  };

  let imageUrl =
    resolveUrl(getMetaContent(html, 'og:image:secure_url')) ||
    resolveUrl(getMetaContent(html, 'og:image')) ||
    resolveUrl(getMetaContent(html, 'twitter:image:src')) ||
    resolveUrl(getMetaContent(html, 'twitter:image'));

  if (!imageUrl) {
    const linkMatch = html.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i);
    if (linkMatch?.[1]) imageUrl = resolveUrl(linkMatch[1]);
  }

  const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title =
    getMetaContent(html, 'og:title') ||
    getMetaContent(html, 'twitter:title') ||
    (titleTagMatch?.[1] ? decodeHtmlEntities(titleTagMatch[1]) : '');

  const description =
    getMetaContent(html, 'og:description') ||
    getMetaContent(html, 'twitter:description') ||
    getMetaContent(html, 'description');

  const siteName = getMetaContent(html, 'og:site_name');

  const ldJsonHints = [];
  const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch;
  while ((ldMatch = ldRegex.exec(html)) !== null && ldJsonHints.length < 3) {
    try {
      const parsed = JSON.parse(ldMatch[1].trim());
      const items = Array.isArray(parsed) ? parsed : parsed?.['@graph'] ? parsed['@graph'] : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const type = Array.isArray(item['@type']) ? item['@type'].join(', ') : item['@type'] || '';
        if (!imageUrl && item.image) {
          const imgVal = typeof item.image === 'string' ? item.image : Array.isArray(item.image) ? item.image[0] : item.image.url;
          if (typeof imgVal === 'string') imageUrl = resolveUrl(imgVal);
        }
        if (item.name || item.headline) {
          ldJsonHints.push({
            type: String(type).slice(0, 60),
            name: String(item.name || item.headline).slice(0, 180),
            alternateName: item.alternateName ? String(item.alternateName).slice(0, 120) : ''
          });
        }
      }
    } catch {
      // Malformed JSON-LD on third-party websites is common; skip safely.
    }
  }

  return { title, description, siteName, imageUrl, ldJsonHints };
}

export function cleanTitleClues(...inputs) {
  const seen = new Set();
  const candidates = [];

  const pushCandidate = (raw) => {
    const cleaned = String(raw || '')
      .replace(/\.([a-z0-9]{2,5})$/i, '')
      .replace(/\b(?:1080p|720p|2160p|4k|hdr|bluray|web-?dl|webrip|x264|x265|hevc|aac|hd|uhd|official trailer|teaser trailer|trailer|full movie|full episode|clip|scene|edit|amv|shorts|reels|eng sub|subbed|dubbed|ep\s*\d+|episode\s*\d+|s\d+e\d+|part\s*\d+)\b/gi, ' ')
      .replace(/#\S+/g, ' ')
      .replace(/\b(?:IMDb|YouTube|TikTok|Instagram|Facebook|X|Twitter|Reddit|AniList|MyAnimeList|MyDramaList|Wikipedia|Netflix|Crunchyroll|ReelShort|DramaBox)\b/gi, ' ')
      .replace(/[._]+/g, ' ')
      .replace(/[|•·—–]/g, ' | ')
      .split('|')[0]
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
      .replace(/\s+[-:]\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (cleaned.length >= 2 && cleaned.length <= 90 && !/^(img|image|screenshot|photo|video|untitled|dsc|pxl|screen)\b/i.test(cleaned)) {
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(cleaned);
      }
    }
  };

  for (const input of inputs) {
    if (!input) continue;
    pushCandidate(input);
    // If title looks like "Quoted Title" or "Show Name: Episode", also keep segment before colon
    const colonPart = String(input).split(':')[0];
    if (colonPart && colonPart !== input) pushCandidate(colonPart);
  }

  return candidates.slice(0, 5);
}

function sniffImageMime(buffer, fallback = 'image/jpeg') {
  if (!buffer || buffer.length < 12) return fallback;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return fallback;
}

function detectImageUrl(contentType, url) {
  if (contentType.startsWith('image/')) return true;
  return /\.(?:jpe?g|png|webp|gif|bmp|avif)(?:$|\?)/i.test(url);
}

async function extractMediaFromUrl(rawUrl) {
  const valid = await validatePublicUrl(rawUrl);
  const url = valid.href;
  const host = valid.hostname.toLowerCase();
  const warnings = [];
  const meta = {
    sourceUrl: url,
    domain: host.replace(/^www\./, ''),
    title: '',
    description: '',
    siteName: '',
    imageUrl: '',
    ldJsonHints: [],
    platform: ''
  };

  // YouTube fast path via official oEmbed + high-res thumbnail fallback
  const ytId = extractYouTubeId(url);
  if (ytId) {
    meta.platform = 'YouTube';
    try {
      const oembedRes = await safeFetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
        { maxBytes: 256 * 1024, timeoutMs: 8000, accept: 'application/json' }
      );
      if (oembedRes.ok) {
        const data = JSON.parse(oembedRes.buffer.toString('utf8'));
        meta.title = String(data.title || '');
        meta.description = data.author_name ? `Channel: ${data.author_name}` : '';
        meta.siteName = 'YouTube';
        meta.imageUrl = String(data.thumbnail_url || '');
      }
    } catch {
      // Fall back to static thumbnail below
    }

    const thumbCandidates = [
      `https://i.ytimg.com/vi/${ytId}/maxresdefault.jpg`,
      meta.imageUrl,
      `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    ].filter(Boolean);

    for (const thumbUrl of thumbCandidates) {
      try {
        const imgRes = await safeFetch(thumbUrl, {
          maxBytes: MAX_REMOTE_IMAGE_BYTES,
          timeoutMs: 9000,
          accept: 'image/*'
        });
        if (imgRes.ok && imgRes.buffer.length > 1000 && imgRes.contentType.startsWith('image/')) {
          return {
            buffer: imgRes.buffer,
            mimeType: sniffImageMime(imgRes.buffer, imgRes.contentType.split(';')[0] || 'image/jpeg'),
            imageUrl: thumbUrl,
            meta,
            warnings
          };
        }
      } catch {
        // Try next thumbnail resolution
      }
    }
    return { buffer: null, mimeType: '', imageUrl: meta.imageUrl, meta, warnings };
  }

  // Generic fetch: image or webpage
  const res = await safeFetch(url, {
    maxBytes: MAX_REMOTE_IMAGE_BYTES,
    timeoutMs: 11000,
    accept: 'image/*,text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
  });

  if (res.ok && detectImageUrl(res.contentType, res.url) && res.buffer.length > 200) {
    const guessedMime = res.contentType.startsWith('image/')
      ? res.contentType.split(';')[0]
      : sniffImageMime(res.buffer, 'image/jpeg');
    if (guessedMime.includes('svg')) {
      throw new Error('SVG graphics are not supported for visual recognition. Use JPG, PNG, or WebP.');
    }
    return {
      buffer: res.buffer,
      mimeType: sniffImageMime(res.buffer, guessedMime),
      imageUrl: res.url,
      meta: { ...meta, sourceUrl: res.url, imageUrl: res.url },
      warnings
    };
  }

  if (!res.ok) {
    warnings.push(`The source site returned HTTP ${res.status} and may require login or block automated fetching. If so, upload a screenshot directly.`);
    return { buffer: null, mimeType: '', imageUrl: '', meta, warnings };
  }

  if (res.contentType.includes('text/html') || res.contentType.includes('xhtml') || res.buffer.subarray(0, 500).toString('utf8').toLowerCase().includes('<html')) {
    const html = res.buffer.subarray(0, MAX_REMOTE_HTML_BYTES).toString('utf8');
    const extracted = extractMetaFromHtml(html, res.url);
    Object.assign(meta, extracted, { sourceUrl: res.url });

    if (extracted.imageUrl) {
      try {
        const imgRes = await safeFetch(extracted.imageUrl, {
          maxBytes: MAX_REMOTE_IMAGE_BYTES,
          timeoutMs: 10000,
          accept: 'image/*'
        });
        if (imgRes.ok && imgRes.buffer.length > 500 && detectImageUrl(imgRes.contentType, imgRes.url)) {
          return {
            buffer: imgRes.buffer,
            mimeType: sniffImageMime(imgRes.buffer, imgRes.contentType.split(';')[0] || 'image/jpeg'),
            imageUrl: extracted.imageUrl,
            meta,
            warnings
          };
        }
      } catch {
        warnings.push('Could not download the preview image from that page, so analysis used page metadata clues.');
      }
    } else {
      warnings.push('That link did not expose a preview thumbnail. Uploading a screenshot will produce much higher accuracy.');
    }
    return { buffer: null, mimeType: '', imageUrl: extracted.imageUrl, meta, warnings };
  }

  throw new Error('That link did not return an image or readable web page.');
}

export function formatTimestamp(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

async function searchTraceMoe(buffer, mimeType, apiKey = '') {
  const form = new FormData();
  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
  form.append('image', new Blob([buffer], { type: mimeType || 'image/jpeg' }), `frame.${ext}`);

  const headers = {};
  if (apiKey) headers['x-trace-key'] = apiKey;

  const response = await fetch('https://api.trace.moe/search?anilistInfo&cutBorders=2', {
    method: 'POST',
    body: form,
    headers,
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`trace.moe HTTP ${response.status}: ${errText.slice(0, 120) || 'Service unavailable'}`);
  }

  const data = await response.json();
  if (data.error) throw new Error(`trace.moe: ${data.error}`);
  const results = Array.isArray(data.result) ? data.result : [];

  return results.slice(0, 5).map((item) => {
    const ani = item.anilist && typeof item.anilist === 'object' ? item.anilist : null;
    const titleObj = ani?.title || {};
    const title = titleObj.english || titleObj.romaji || titleObj.native || String(item.filename || 'Unknown Anime').replace(/\.[a-z0-9]{2,4}$/i, '');
    const similarityPct = Math.round((Number(item.similarity) || 0) * 1000) / 10;
    const episode = item.episode ?? item.episode_start ?? null;
    const fromSec = typeof item.from === 'number' ? item.from : null;
    const toSec = typeof item.to === 'number' ? item.to : null;
    const videoUrl = item.video ? `${item.video}${item.video.includes('?') ? '&' : '?'}mute` : '';
    return {
      source: 'trace.moe',
      anilistId: ani?.id || (typeof item.anilist === 'number' ? item.anilist : null),
      malId: ani?.idMal || null,
      title,
      originalTitle: titleObj.native || (titleObj.romaji !== title ? titleObj.romaji : '') || '',
      synonyms: Array.isArray(ani?.synonyms) ? ani.synonyms.slice(0, 4) : [],
      category: 'Anime',
      similarity: similarityPct,
      episode: episode !== null ? `Episode ${episode}` : '',
      timestamp: fromSec !== null ? `${formatTimestamp(fromSec)}${toSec !== null ? ` – ${formatTimestamp(toSec)}` : ''}` : '',
      videoPreviewUrl: videoUrl,
      sceneThumbUrl: item.image || '',
      isAdult: Boolean(ani?.isAdult)
    };
  });
}

export function parseModelJson(rawText = '') {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const tryParse = (str) => {
    try {
      const obj = JSON.parse(str);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  };

  let parsed = tryParse(text);
  if (parsed) return parsed;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    parsed = tryParse(fenced[1].trim());
    if (parsed) return parsed;
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    parsed = tryParse(text.slice(start, end + 1));
    if (parsed) return parsed;
  }
  return null;
}

function buildVisionPrompt({ hint, category, meta, aspectNote, traceCandidates }) {
  const clueLines = [];
  if (category && category !== 'auto') clueLines.push(`User category filter: ${category}`);
  if (hint) clueLines.push(`User hint/context: ${hint}`);
  if (aspectNote) clueLines.push(`Image framing clue: ${aspectNote}`);
  if (meta?.sourceUrl) clueLines.push(`Source URL domain: ${meta.domain}`);
  if (meta?.title) clueLines.push(`Source page title: ${meta.title}`);
  if (meta?.description) clueLines.push(`Source page description: ${meta.description.slice(0, 320)}`);
  if (meta?.ldJsonHints?.length) {
    clueLines.push(`Structured page hints: ${meta.ldJsonHints.map((h) => `${h.type}: ${h.name}`).join(' | ')}`);
  }
  if (traceCandidates?.length && traceCandidates[0].similarity >= 78) {
    clueLines.push(
      `Automated anime scene index top hit: "${traceCandidates[0].title}" (${traceCandidates[0].similarity}% similarity). Treat as strong evidence ONLY if the image is actually anime/animation and matches visually.`
    );
  }

  return `You are FrameFind, an expert visual media identification system covering EVERY category of visual media worldwide:
- Feature Movies (Hollywood, Bollywood/Indian, Korean, Japanese, Chinese, European, indie, animated films)
- Anime (TV series, movies, OVAs, donghua)
- Short Dramas & Vertical Micro-Dramas (ReelShort, DramaBox, ShortMax, GoodShort, FlickReels, Kalos TV, Douyin/Kuaishou mini-dramas, YouTube Shorts / Instagram Reels dramas)
- TV Series, K-Dramas, C-Dramas, J-Dramas, Web Series, Reality Shows
- Manga, Manhwa, Manhua, Webtoons, Comics
- Music Videos, Video Games, Documentaries, Viral Clips, YouTube Videos, Art

Carefully inspect EVERY visual clue in the image:
1. Actors' faces, likenesses, character designs, hairstyles, costumes, uniforms
2. Hardcoded subtitles, dialogue text, captions, title cards, watermarks, platform logos (e.g., ReelShort, DramaBox, Netflix, iQIYI, Viki, Crunchyroll, TVB, Zee5, Hotstar)
3. Cinematography, color grading, era/setting, landmarks, iconic scene composition
4. Aspect ratio (9:16 vertical clips are very often short dramas, Reels, Shorts, or edited clips)
5. Any provided source metadata or user hints

${clueLines.length ? `Context clues:\n${clueLines.map((c) => `- ${c}`).join('\n')}\n` : ''}
Respond ONLY with a valid JSON object matching this exact schema (no markdown fences, no extra prose):
{
  "identified": true,
  "title": "Exact canonical English or best-known title (empty string if truly unknown)",
  "originalTitle": "Native/original language title if different, else empty string",
  "category": "Movie | Anime | Short Drama | TV Series | K-Drama | C-Drama | Web Series | Animated Film | Music Video | Video Game | Manga/Webtoon | Documentary | Other",
  "subCategory": "Optional specific label like 'Vertical Short Drama' or 'Sci-Fi Film' or 'Shonen Anime'",
  "year": "Release year or empty string",
  "episodeOrScene": "Episode number, season, or brief scene label if recognizable, else empty string",
  "confidence": 85,
  "statusLabel": "Identified | Likely Match | Best Guess | Unrecognized",
  "charactersOrActors": ["Actor or character names visible"],
  "platformHint": "Likely platform/studio if visible or known (e.g. ReelShort, DramaBox, Netflix, A24, MAPPA), else empty string",
  "reasoning": "Concise 1-2 sentence explanation of the exact visual clues that identified this work.",
  "visualClues": ["Short tag of key clue 1", "Short tag of key clue 2"],
  "searchQueries": ["Best exact search query to verify or find watch links"],
  "candidates": [
    {
      "title": "Alternative possible title",
      "originalTitle": "",
      "category": "Movie",
      "year": "",
      "confidence": 40,
      "note": "Why it might be this instead"
    }
  ]
}

Be strictly honest with confidence:
- 85–100: unmistakable match (exact actors/scene/character/title card)
- 60–84: strong match with minor uncertainty
- 30–59: plausible best guess (clearly mark statusLabel as "Best Guess")
- 0–29: genuinely unrecognized (set identified: false, title: "", explain why and provide helpful clues/searchQueries). Never invent fake titles.`;
}

async function analyzeWithGemini({ buffer, mimeType, apiKey, model, enableGrounding, prompt }) {
  const cleanModel = String(model || 'gemini-3.5-flash-lite').replace(/[^a-zA-Z0-9._-]/g, '');
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent`;

  const callApi = async (useGrounding) => {
    const parts = [];
    if (buffer) {
      parts.push({
        inline_data: {
          mime_type: mimeType || 'image/jpeg',
          data: buffer.toString('base64')
        }
      });
    }
    parts.push({ text: prompt });

    const body = {
      contents: [{ role: 'user', parts }]
    };

    if (useGrounding) {
      body.tools = [{ google_search: {} }];
    } else {
      body.generationConfig = { responseMimeType: 'application/json' };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const error = new Error(`Gemini HTTP ${res.status}: ${errBody.slice(0, 220)}`);
      error.status = res.status;
      throw error;
    }
    return res.json();
  };

  let data;
  let usedGrounding = false;
  if (enableGrounding) {
    try {
      data = await callApi(true);
      usedGrounding = true;
    } catch (err) {
      // Free-tier keys or certain regions reject google_search grounding; fall back cleanly.
      if (err.status === 400 || err.status === 403 || err.status === 429) {
        data = await callApi(false);
      } else {
        throw err;
      }
    }
  } else {
    data = await callApi(false);
  }

  const candidate = data?.candidates?.[0];
  const rawText = (candidate?.content?.parts || [])
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('\n')
    .trim();

  const parsed = parseModelJson(rawText);
  if (!parsed) {
    throw new Error('Gemini returned an unreadable response format.');
  }

  const citations = [];
  const chunks = candidate?.groundingMetadata?.groundingChunks || [];
  for (const ch of chunks) {
    if (ch?.web?.uri) {
      citations.push({
        title: String(ch.web.title || ch.web.uri).slice(0, 100),
        url: String(ch.web.uri)
      });
    }
  }

  return {
    provider: `Gemini (${cleanModel}${usedGrounding ? ' + Search' : ''})`,
    result: normalizeAiResult(parsed),
    citations: citations.slice(0, 5)
  };
}

async function analyzeWithOpenAi({ buffer, mimeType, apiKey, baseUrl, model, prompt, allowLoopback = false }) {
  const cleanedBase = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  await validatePublicUrl(cleanedBase, { allowLoopback });
  const endpoint = `${cleanedBase}/chat/completions`;
  const cleanModel = String(model || 'gpt-4o-mini').trim();

  const userContent = [];
  if (buffer) {
    userContent.push({
      type: 'image_url',
      image_url: { url: `data:${mimeType || 'image/jpeg'};base64,${buffer.toString('base64')}` }
    });
  }
  userContent.push({ type: 'text', text: prompt });

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: cleanModel,
      messages: [{ role: 'user', content: userContent }],
      max_tokens: 900
    }),
    signal: AbortSignal.timeout(30000)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Vision API HTTP ${res.status}: ${errText.slice(0, 220)}`);
  }

  const data = await res.json();
  const rawText = data?.choices?.[0]?.message?.content || '';
  const parsed = parseModelJson(rawText);
  if (!parsed) throw new Error('Vision API returned an unreadable response format.');

  return {
    provider: `Vision API (${cleanModel})`,
    result: normalizeAiResult(parsed),
    citations: []
  };
}

function normalizeAiResult(parsed) {
  const confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0)));
  const title = String(parsed.title || '').trim();
  const identified = Boolean(parsed.identified && title && confidence >= 30);
  return {
    identified,
    title,
    originalTitle: String(parsed.originalTitle || '').trim(),
    category: String(parsed.category || 'Other').trim(),
    subCategory: String(parsed.subCategory || '').trim(),
    year: String(parsed.year || '').trim(),
    episodeOrScene: String(parsed.episodeOrScene || '').trim(),
    confidence,
    statusLabel: String(
      parsed.statusLabel || (confidence >= 85 ? 'Identified' : confidence >= 60 ? 'Likely Match' : confidence >= 30 ? 'Best Guess' : 'Unrecognized')
    ).trim(),
    charactersOrActors: Array.isArray(parsed.charactersOrActors) ? parsed.charactersOrActors.map(String).slice(0, 6) : [],
    platformHint: String(parsed.platformHint || '').trim(),
    reasoning: String(parsed.reasoning || '').trim(),
    visualClues: Array.isArray(parsed.visualClues) ? parsed.visualClues.map(String).slice(0, 8) : [],
    searchQueries: Array.isArray(parsed.searchQueries) ? parsed.searchQueries.map(String).slice(0, 4) : [],
    candidates: Array.isArray(parsed.candidates)
      ? parsed.candidates
          .filter((c) => c && c.title)
          .slice(0, 5)
          .map((c) => ({
            title: String(c.title).trim(),
            originalTitle: String(c.originalTitle || '').trim(),
            category: String(c.category || parsed.category || 'Other').trim(),
            year: String(c.year || '').trim(),
            confidence: Math.max(0, Math.min(100, Math.round(Number(c.confidence) || 0))),
            note: String(c.note || '').trim()
          }))
      : []
  };
}

function getCachedMetadata(key) {
  const entry = metadataCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    metadataCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedMetadata(key, value) {
  if (metadataCache.size >= METADATA_CACHE_MAX) {
    const oldest = metadataCache.keys().next().value;
    if (oldest) metadataCache.delete(oldest);
  }
  metadataCache.set(key, { value, expiresAt: Date.now() + METADATA_CACHE_TTL_MS });
}

function stripHtmlTags(text = '') {
  return decodeHtmlEntities(String(text).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''));
}

async function fetchAniListMetadata({ title, id }) {
  const query = id
    ? `query ($id: Int) { Media(id: $id, type: ANIME) { id idMal title { english romaji native } description(asHtml: false) episodes duration seasonYear format genres averageScore coverImage { extraLarge large } bannerImage studios(isMain: true) { nodes { name } } siteUrl isAdult } }`
    : `query ($search: String) { Media(search: $search, type: ANIME) { id idMal title { english romaji native } description(asHtml: false) episodes duration seasonYear format genres averageScore coverImage { extraLarge large } bannerImage studios(isMain: true) { nodes { name } } siteUrl isAdult } }`;

  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables: id ? { id: Number(id) } : { search: title } }),
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) return null;
  const json = await res.json();
  const m = json?.data?.Media;
  if (!m) return null;

  return {
    source: 'AniList',
    verifiedTitle: m.title?.english || m.title?.romaji || m.title?.native || '',
    originalTitle: m.title?.native || m.title?.romaji || '',
    year: m.seasonYear ? String(m.seasonYear) : '',
    posterUrl: m.coverImage?.extraLarge || m.coverImage?.large || '',
    bannerUrl: m.bannerImage || '',
    synopsis: stripHtmlTags(m.description || '').slice(0, 460),
    genres: Array.isArray(m.genres) ? m.genres.slice(0, 4) : [],
    rating: m.averageScore ? `${(m.averageScore / 10).toFixed(1)}/10` : '',
    episodes: m.episodes ? `${m.episodes} ep` : '',
    runtime: m.duration ? `${m.duration} min` : '',
    studio: m.studios?.nodes?.[0]?.name || '',
    format: m.format || 'ANIME',
    externalUrl: m.siteUrl || '',
    malUrl: m.idMal ? `https://myanimelist.net/anime/${m.idMal}` : '',
    isAdult: Boolean(m.isAdult)
  };
}

async function fetchJikanMetadata(title) {
  const res = await fetch(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(title)}&limit=1`, {
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) return null;
  const json = await res.json();
  const m = json?.data?.[0];
  if (!m) return null;
  return {
    source: 'MyAnimeList',
    verifiedTitle: m.title_english || m.title || '',
    originalTitle: m.title_japanese || '',
    year: m.year ? String(m.year) : '',
    posterUrl: m.images?.jpg?.large_image_url || m.images?.jpg?.image_url || '',
    bannerUrl: '',
    synopsis: String(m.synopsis || '').slice(0, 460),
    genres: Array.isArray(m.genres) ? m.genres.map((g) => g.name).slice(0, 4) : [],
    rating: m.score ? `${Number(m.score).toFixed(1)}/10` : '',
    episodes: m.episodes ? `${m.episodes} ep` : '',
    runtime: m.duration || '',
    studio: m.studios?.[0]?.name || '',
    format: m.type || 'ANIME',
    externalUrl: m.url || '',
    malUrl: m.url || ''
  };
}

async function fetchTvMazeMetadata(title) {
  const res = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, {
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) return null;
  const list = await res.json();
  const show = list?.[0]?.show;
  if (!show) return null;
  return {
    source: 'TVMaze',
    verifiedTitle: show.name || '',
    originalTitle: '',
    year: show.premiered ? String(show.premiered).slice(0, 4) : '',
    posterUrl: show.image?.original || show.image?.medium || '',
    bannerUrl: '',
    synopsis: stripHtmlTags(show.summary || '').slice(0, 460),
    genres: Array.isArray(show.genres) ? show.genres.slice(0, 4) : [],
    rating: show.rating?.average ? `${Number(show.rating.average).toFixed(1)}/10` : '',
    episodes: '',
    runtime: show.averageRuntime ? `${show.averageRuntime} min` : '',
    studio: show.network?.name || show.webChannel?.name || '',
    format: show.type || 'Series',
    externalUrl: show.url || '',
    imdbUrl: show.externals?.imdb ? `https://www.imdb.com/title/${show.externals.imdb}/` : ''
  };
}

async function fetchItunesMovieMetadata(title) {
  const res = await fetch(
    `https://itunes.apple.com/search?media=movie&entity=movie&limit=3&term=${encodeURIComponent(title)}`,
    { signal: AbortSignal.timeout(7000) }
  );
  if (!res.ok) return null;
  const json = await res.json();
  const hit = json?.results?.[0];
  if (!hit) return null;
  const poster = hit.artworkUrl100 ? String(hit.artworkUrl100).replace(/100x100bb/i, '600x900bb') : '';
  return {
    source: 'iTunes Catalog',
    verifiedTitle: hit.trackName || '',
    originalTitle: '',
    year: hit.releaseDate ? String(hit.releaseDate).slice(0, 4) : '',
    posterUrl: poster,
    bannerUrl: '',
    synopsis: String(hit.longDescription || hit.shortDescription || '').slice(0, 460),
    genres: hit.primaryGenreName ? [hit.primaryGenreName] : [],
    rating: hit.contentAdvisoryRating || '',
    episodes: '',
    runtime: hit.trackTimeMillis ? `${Math.round(hit.trackTimeMillis / 60000)} min` : '',
    studio: hit.artistName || '',
    format: 'Movie',
    externalUrl: hit.trackViewUrl || ''
  };
}

async function fetchTmdbMetadata(title, category, tmdbKey) {
  if (!tmdbKey) return null;
  const cat = String(category || '').toLowerCase();
  const endpoint = cat.includes('movie') || cat.includes('film') ? 'movie' : cat.includes('tv') || cat.includes('drama') || cat.includes('series') ? 'tv' : 'multi';
  const res = await fetch(
    `https://api.themoviedb.org/3/search/${endpoint}?api_key=${encodeURIComponent(tmdbKey)}&query=${encodeURIComponent(title)}&include_adult=false`,
    { signal: AbortSignal.timeout(7000) }
  );
  if (!res.ok) return null;
  const json = await res.json();
  const hit = (json?.results || []).find((r) => r.media_type !== 'person');
  if (!hit) return null;
  const isMovie = endpoint === 'movie' || hit.media_type === 'movie';
  return {
    source: 'TMDB',
    verifiedTitle: hit.title || hit.name || '',
    originalTitle: hit.original_title || hit.original_name || '',
    year: String(hit.release_date || hit.first_air_date || '').slice(0, 4),
    posterUrl: hit.poster_path ? `https://image.tmdb.org/t/p/w500${hit.poster_path}` : '',
    bannerUrl: hit.backdrop_path ? `https://image.tmdb.org/t/p/w1280${hit.backdrop_path}` : '',
    synopsis: String(hit.overview || '').slice(0, 460),
    genres: [],
    rating: hit.vote_average ? `${Number(hit.vote_average).toFixed(1)}/10` : '',
    episodes: '',
    runtime: '',
    studio: '',
    format: isMovie ? 'Movie' : 'Series',
    externalUrl: `https://www.themoviedb.org/${isMovie ? 'movie' : 'tv'}/${hit.id}`
  };
}

async function fetchWikipediaSummary(title) {
  const searchRes = await fetch(
    `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(title)}&limit=1&namespace=0&format=json`,
    {
      headers: { 'User-Agent': FETCH_USER_AGENT },
      signal: AbortSignal.timeout(7000)
    }
  );
  if (!searchRes.ok) return null;
  const searchJson = await searchRes.json();
  const pageTitle = searchJson?.[1]?.[0];
  if (!pageTitle) return null;

  const summaryRes = await fetch(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`,
    {
      headers: { 'User-Agent': FETCH_USER_AGENT },
      signal: AbortSignal.timeout(7000)
    }
  );
  if (!summaryRes.ok) return null;
  const s = await summaryRes.json();
  if (!s?.title || s.type === 'disambiguation') return null;

  return {
    source: 'Wikipedia',
    verifiedTitle: s.title,
    originalTitle: '',
    year: '',
    posterUrl: s.originalimage?.source || s.thumbnail?.source || '',
    bannerUrl: '',
    synopsis: String(s.extract || '').slice(0, 460),
    genres: s.description ? [s.description] : [],
    rating: '',
    episodes: '',
    runtime: '',
    studio: '',
    format: '',
    externalUrl: s.content_urls?.desktop?.page || ''
  };
}

function titlesRoughlyMatch(a = '', b = '') {
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const tokensA = new Set(na.split(' ').filter((w) => w.length > 2));
  const tokensB = new Set(nb.split(' ').filter((w) => w.length > 2));
  if (!tokensA.size || !tokensB.size) return false;
  let overlap = 0;
  for (const t of tokensA) if (tokensB.has(t)) overlap++;
  return overlap / Math.min(tokensA.size, tokensB.size) >= 0.6;
}

export async function enrichMetadata({ title, category = '', anilistId = null, tmdbKey = '' }) {
  if (!title && !anilistId) return null;
  const cacheKey = `${anilistId || ''}|${category}|${title}`.toLowerCase();
  const cached = getCachedMetadata(cacheKey);
  if (cached) return cached;

  const cat = String(category || '').toLowerCase();
  let result = null;

  try {
    if (anilistId || cat.includes('anime') || cat.includes('donghua')) {
      result = await fetchAniListMetadata({ title, id: anilistId }).catch(() => null);
      if (!result && title) result = await fetchJikanMetadata(title).catch(() => null);
    } else if (cat.includes('movie') || cat.includes('animated film')) {
      if (tmdbKey) result = await fetchTmdbMetadata(title, 'movie', tmdbKey).catch(() => null);
      if (!result) result = await fetchItunesMovieMetadata(title).catch(() => null);
      if (!result) result = await fetchWikipediaSummary(title).catch(() => null);
    } else if (cat.includes('drama') || cat.includes('series') || cat.includes('tv')) {
      if (tmdbKey) result = await fetchTmdbMetadata(title, 'tv', tmdbKey).catch(() => null);
      if (!result) result = await fetchTvMazeMetadata(title).catch(() => null);
      if (!result) result = await fetchWikipediaSummary(title).catch(() => null);
    } else {
      result = await fetchWikipediaSummary(title).catch(() => null);
    }

    // Guard against unrelated fuzzy database hits polluting the verified card
    if (result && !anilistId && title && !titlesRoughlyMatch(title, result.verifiedTitle)) {
      result = null;
    }
  } catch {
    result = null;
  }

  if (result) setCachedMetadata(cacheKey, result);
  return result;
}

export function buildExternalLinks({ title, category = '', metadata = null, platformHint = '' }) {
  const q = encodeURIComponent(title || '');
  const cat = String(category || '').toLowerCase();
  const links = [];

  if (metadata?.externalUrl) {
    links.push({ label: metadata.source || 'Details', url: metadata.externalUrl });
  }
  if (metadata?.malUrl && metadata.malUrl !== metadata?.externalUrl) {
    links.push({ label: 'MyAnimeList', url: metadata.malUrl });
  }
  if (metadata?.imdbUrl) {
    links.push({ label: 'IMDb', url: metadata.imdbUrl });
  }

  if (!title) return links;

  if (cat.includes('anime')) {
    if (!links.some((l) => l.label === 'AniList')) {
      links.push({ label: 'AniList', url: `https://anilist.co/search/anime?search=${q}` });
    }
    if (!links.some((l) => l.label === 'MyAnimeList')) {
      links.push({ label: 'MyAnimeList', url: `https://myanimelist.net/anime.php?q=${q}` });
    }
  } else if (cat.includes('short drama')) {
    links.push({ label: 'MyDramaList', url: `https://mydramalist.com/search?q=${q}` });
    links.push({ label: 'YouTube', url: `https://www.youtube.com/results?search_query=${encodeURIComponent(`${title} ${platformHint || 'short drama'}`.trim())}` });
  } else if (cat.includes('drama')) {
    links.push({ label: 'MyDramaList', url: `https://mydramalist.com/search?q=${q}` });
    links.push({ label: 'IMDb', url: `https://www.imdb.com/find/?q=${q}` });
  } else {
    if (!links.some((l) => l.label === 'IMDb')) {
      links.push({ label: 'IMDb', url: `https://www.imdb.com/find/?q=${q}` });
    }
    links.push({ label: 'JustWatch', url: `https://www.justwatch.com/us/search?q=${q}` });
  }

  links.push({ label: 'Google', url: `https://www.google.com/search?q=${encodeURIComponent(`${title} ${category}`.trim())}` });
  return links.slice(0, 5);
}

export function buildReverseSearchLinks(imageUrl = '') {
  const validHttp = /^https?:\/\//i.test(imageUrl);
  const enc = validHttp ? encodeURIComponent(imageUrl) : '';
  return [
    {
      label: 'Google Lens',
      url: enc ? `https://lens.google.com/uploadbyurl?url=${enc}` : 'https://lens.google.com/'
    },
    {
      label: 'Yandex Images',
      url: enc ? `https://yandex.com/images/search?rpt=imageview&url=${enc}` : 'https://yandex.com/images/'
    },
    {
      label: 'SauceNAO',
      url: enc ? `https://saucenao.com/search.php?url=${enc}` : 'https://saucenao.com/'
    },
    {
      label: 'IQDB',
      url: enc ? `https://iqdb.org/?url=${enc}` : 'https://iqdb.org/'
    },
    {
      label: 'TinEye',
      url: enc ? `https://tineye.com/search?url=${enc}` : 'https://tineye.com/'
    }
  ];
}

async function searchMetadataByClues(clues, categoryHint = 'auto', tmdbKey = '') {
  if (!clues.length) return null;
  const primary = clues[0];
  const searches = [];
  const wantAll = !categoryHint || categoryHint === 'auto';

  if (wantAll || categoryHint === 'anime') {
    searches.push(fetchAniListMetadata({ title: primary }).then((m) => (m ? { ...m, category: 'Anime' } : null)).catch(() => null));
  }
  if (wantAll || categoryHint === 'movie') {
    if (tmdbKey) searches.push(fetchTmdbMetadata(primary, 'movie', tmdbKey).then((m) => (m ? { ...m, category: 'Movie' } : null)).catch(() => null));
    searches.push(fetchItunesMovieMetadata(primary).then((m) => (m ? { ...m, category: 'Movie' } : null)).catch(() => null));
  }
  if (wantAll || categoryHint === 'short-drama' || categoryHint === 'series') {
    searches.push(fetchTvMazeMetadata(primary).then((m) => (m ? { ...m, category: 'TV Series' } : null)).catch(() => null));
  }
  searches.push(fetchWikipediaSummary(primary).then((m) => (m ? { ...m, category: m.format || 'Visual Media' } : null)).catch(() => null));

  const results = (await Promise.all(searches)).filter(Boolean);
  for (const hit of results) {
    if (titlesRoughlyMatch(primary, hit.verifiedTitle)) {
      return hit;
    }
  }
  return null;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error('Request payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(cleanPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const target = path.resolve(PUBLIC_DIR, `.${decoded}`);
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (path.extname(decoded) === '' && fs.existsSync(fallback)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      fs.createReadStream(fallback).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  fs.createReadStream(target).pipe(res);
}

function headerValue(req, name) {
  const v = req.headers[name.toLowerCase()];
  return typeof v === 'string' ? v.trim() : '';
}

function getEffectiveConfig(req) {
  const geminiKey = headerValue(req, 'x-gemini-key') || process.env.GEMINI_API_KEY || '';
  const geminiModel = headerValue(req, 'x-gemini-model') || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const enableGrounding =
    headerValue(req, 'x-gemini-grounding') === 'true' ||
    String(process.env.GEMINI_ENABLE_GROUNDING || '').toLowerCase() === 'true';
  const openaiKey = headerValue(req, 'x-openai-key') || process.env.OPENAI_API_KEY || '';
  const openaiBaseUrl = headerValue(req, 'x-openai-base-url') || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const openaiModel = headerValue(req, 'x-openai-model') || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const tmdbKey = headerValue(req, 'x-tmdb-key') || process.env.TMDB_API_KEY || '';
  const traceKey = headerValue(req, 'x-trace-key') || process.env.TRACE_MOE_KEY || '';
  return { geminiKey, geminiModel, enableGrounding, openaiKey, openaiBaseUrl, openaiModel, tmdbKey, traceKey };
}

function decodeBase64Image(rawBase64, declaredMime = 'image/jpeg') {
  const str = String(rawBase64 || '').trim();
  const dataUrlMatch = str.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
  const mime = dataUrlMatch ? dataUrlMatch[1].toLowerCase() : String(declaredMime || 'image/jpeg').toLowerCase();
  const payload = dataUrlMatch ? dataUrlMatch[2] : str;
  if (mime.includes('svg')) {
    throw new Error('SVG files are not supported. Upload a JPG, PNG, or WebP screenshot.');
  }
  const buffer = Buffer.from(payload, 'base64');
  if (buffer.length < 100) {
    throw new Error('The uploaded image appears empty or corrupted.');
  }
  if (buffer.length > MAX_REMOTE_IMAGE_BYTES) {
    throw new Error('Image exceeds the 12 MB limit.');
  }
  return { buffer, mimeType: sniffImageMime(buffer, mime) };
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;

    try {
      // Health / engine readiness
      if (req.method === 'GET' && pathname === '/api/health') {
        const cfg = getEffectiveConfig(req);
        return sendJson(res, 200, {
          ok: true,
          server: 'framefind',
          version: '1.0.0',
          isLoopback: isLoopbackAddress(req.socket?.remoteAddress),
          engines: {
            traceMoe: true,
            urlExtractor: true,
            metadataLookup: true,
            gemini: Boolean(cfg.geminiKey),
            openai: Boolean(cfg.openaiKey),
            tmdb: Boolean(cfg.tmdbKey),
            traceKey: Boolean(cfg.traceKey)
          },
          defaults: {
            geminiModel: cfg.geminiModel,
            enableGrounding: cfg.enableGrounding,
            openaiBaseUrl: cfg.openaiBaseUrl,
            openaiModel: cfg.openaiModel
          }
        });
      }

      // Loopback-only local .env config persistence
      if (req.method === 'POST' && pathname === '/api/config') {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          return sendJson(res, 403, { error: 'Saving server configuration is only permitted from localhost (127.0.0.1).' });
        }
        const body = await readJsonBody(req, 64 * 1024);
        const mapping = {
          geminiApiKey: 'GEMINI_API_KEY',
          geminiModel: 'GEMINI_MODEL',
          geminiEnableGrounding: 'GEMINI_ENABLE_GROUNDING',
          openaiApiKey: 'OPENAI_API_KEY',
          openaiBaseUrl: 'OPENAI_BASE_URL',
          openaiModel: 'OPENAI_MODEL',
          tmdbApiKey: 'TMDB_API_KEY',
          traceMoeKey: 'TRACE_MOE_KEY'
        };
        const updates = {};
        for (const [jsonKey, envKey] of Object.entries(mapping)) {
          if (Object.prototype.hasOwnProperty.call(body, jsonKey)) {
            updates[envKey] = typeof body[jsonKey] === 'boolean' ? String(body[jsonKey]) : body[jsonKey];
          }
        }
        saveEnvValues(updates);
        return sendJson(res, 200, { ok: true, saved: Object.keys(updates) });
      }

      // Direct metadata lookup endpoint
      if (req.method === 'GET' && pathname === '/api/lookup') {
        const title = reqUrl.searchParams.get('title') || '';
        const category = reqUrl.searchParams.get('category') || '';
        if (!title.trim()) return sendJson(res, 400, { error: 'Missing title parameter.' });
        const cfg = getEffectiveConfig(req);
        const metadata = await enrichMetadata({ title: title.trim(), category, tmdbKey: cfg.tmdbKey });
        return sendJson(res, 200, { ok: true, metadata });
      }

      // Main recognition pipeline
      if (req.method === 'POST' && pathname === '/api/analyze') {
        const startedAt = Date.now();
        const body = await readJsonBody(req);
        const cfg = getEffectiveConfig(req);
        const hint = String(body.hint || '').trim().slice(0, 400);
        const fileName = String(body.fileName || '').trim().slice(0, 180);
        const category = String(body.category || 'auto').trim().toLowerCase();
        const aspectNote = String(body.aspectNote || '').trim().slice(0, 120);
        const enableGrounding = body.enableGrounding === true || cfg.enableGrounding;
        const rawUrl = String(body.url || '').trim();

        let buffer = null;
        let mimeType = 'image/jpeg';
        let previewDataUrl = '';
        let sourceImageUrl = '';
        let meta = null;
        const warnings = [];
        const steps = [];

        if (body.imageBase64) {
          const decoded = decodeBase64Image(body.imageBase64, body.mimeType);
          buffer = decoded.buffer;
          mimeType = decoded.mimeType;
          steps.push({ id: 'input', label: 'Frame loaded', status: 'done', detail: `${Math.round(buffer.length / 1024)} KB` });
        } else if (rawUrl) {
          const extracted = await extractMediaFromUrl(rawUrl);
          buffer = extracted.buffer;
          mimeType = extracted.mimeType || 'image/jpeg';
          sourceImageUrl = extracted.imageUrl || '';
          meta = extracted.meta;
          warnings.push(...extracted.warnings);
          if (buffer && buffer.length <= 2.5 * 1024 * 1024) {
            previewDataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
          }
          steps.push({
            id: 'input',
            label: buffer ? 'Link frame extracted' : 'Link metadata extracted',
            status: buffer ? 'done' : 'warn',
            detail: meta?.platform || meta?.domain || 'Remote URL'
          });
        } else {
          return sendJson(res, 400, { error: 'Please upload an image/screenshot, pick a video frame, or paste a link.' });
        }

        // Run trace.moe anime search (no key needed!) when image exists and category allows anime
        let traceCandidates = [];
        let traceError = '';
        const shouldRunTrace = Boolean(buffer) && (category === 'auto' || category === 'anime');
        if (shouldRunTrace) {
          try {
            traceCandidates = await searchTraceMoe(buffer, mimeType, cfg.traceKey);
            steps.push({
              id: 'trace',
              label: 'Anime scene index',
              status: traceCandidates.length && traceCandidates[0].similarity >= 87 ? 'done' : 'neutral',
              detail: traceCandidates.length
                ? `Top hit ${traceCandidates[0].similarity}%`
                : 'No anime hits'
            });
          } catch (err) {
            traceError = err.message;
            warnings.push(`Anime scene lookup unavailable right now (${err.message.slice(0, 100)}).`);
            steps.push({ id: 'trace', label: 'Anime scene index', status: 'warn', detail: 'Unavailable' });
          }
        }

        // Run AI Vision (Gemini preferred, OpenAI-compatible fallback)
        let aiOutcome = null;
        let aiError = '';
        const hasVision = Boolean(cfg.geminiKey || cfg.openaiKey);
        const canSendToVision = Boolean(buffer || meta?.title || hint);

        if (hasVision && canSendToVision) {
          const prompt = buildVisionPrompt({ hint, category, meta, aspectNote, traceCandidates });
          if (cfg.geminiKey) {
            try {
              aiOutcome = await analyzeWithGemini({
                buffer,
                mimeType,
                apiKey: cfg.geminiKey,
                model: cfg.geminiModel,
                enableGrounding,
                prompt
              });
              steps.push({
                id: 'vision',
                label: 'AI visual analysis',
                status: aiOutcome.result.identified ? 'done' : 'neutral',
                detail: aiOutcome.provider
              });
            } catch (err) {
              aiError = err.message;
              warnings.push(`Gemini analysis failed: ${err.message.slice(0, 140)}`);
            }
          }
          if (!aiOutcome && cfg.openaiKey) {
            try {
              aiOutcome = await analyzeWithOpenAi({
                buffer,
                mimeType,
                apiKey: cfg.openaiKey,
                baseUrl: cfg.openaiBaseUrl,
                model: cfg.openaiModel,
                prompt,
                allowLoopback: isLoopbackAddress(req.socket?.remoteAddress)
              });
              steps.push({
                id: 'vision',
                label: 'AI visual analysis',
                status: aiOutcome.result.identified ? 'done' : 'neutral',
                detail: aiOutcome.provider
              });
            } catch (err) {
              aiError = err.message;
              warnings.push(`OpenAI-compatible vision failed: ${err.message.slice(0, 140)}`);
            }
          }
          if (!aiOutcome && aiError) {
            steps.push({ id: 'vision', label: 'AI visual analysis', status: 'error', detail: 'Error' });
          }
        } else {
          steps.push({
            id: 'vision',
            label: 'AI visual analysis',
            status: 'skipped',
            detail: 'Add Gemini key in Settings'
          });
        }

        // Fuse engines honestly
        const topTrace = traceCandidates[0] || null;
        const traceStrong = Boolean(topTrace && topTrace.similarity >= 90);
        const tracePossible = Boolean(topTrace && topTrace.similarity >= 85);
        const aiTop = aiOutcome?.result || null;

        let match = null;
        let alternatives = [];
        let status = 'unrecognized';
        let needsVisionKey = false;
        let citations = aiOutcome?.citations || [];

        if (aiTop && aiTop.identified && (!traceStrong || category === 'movie' || category === 'short-drama' || category === 'series' || aiTop.category.toLowerCase().includes('movie') || aiTop.category.toLowerCase().includes('drama') || aiTop.category.toLowerCase().includes('series'))) {
          status = aiTop.confidence >= 85 ? 'identified' : aiTop.confidence >= 60 ? 'likely' : 'guess';
          match = {
            title: aiTop.title,
            originalTitle: aiTop.originalTitle,
            category: aiTop.category,
            subCategory: aiTop.subCategory,
            year: aiTop.year,
            episodeOrScene: aiTop.episodeOrScene,
            confidence: aiTop.confidence,
            statusLabel: aiTop.statusLabel,
            reasoning: aiTop.reasoning,
            visualClues: aiTop.visualClues,
            charactersOrActors: aiTop.charactersOrActors,
            platformHint: aiTop.platformHint,
            engine: aiOutcome.provider,
            videoPreviewUrl: '',
            sceneThumbUrl: '',
            timestamp: '',
            anilistId: null,
            isAdult: false
          };

          // Merge trace.moe exact episode/video preview if both agree on anime!
          if (tracePossible && topTrace && (aiTop.category.toLowerCase().includes('anime') || titlesRoughlyMatch(aiTop.title, topTrace.title))) {
            match.episodeOrScene = match.episodeOrScene || topTrace.episode;
            match.timestamp = topTrace.timestamp;
            match.videoPreviewUrl = topTrace.videoPreviewUrl;
            match.sceneThumbUrl = topTrace.sceneThumbUrl;
            match.anilistId = topTrace.anilistId;
            match.isAdult = topTrace.isAdult;
            match.engine = `${aiOutcome.provider} + trace.moe`;
            match.confidence = Math.max(match.confidence, Math.round(topTrace.similarity));
          }

          alternatives = aiTop.candidates.map((c) => ({
            title: c.title,
            originalTitle: c.originalTitle,
            category: c.category,
            year: c.year,
            confidence: c.confidence,
            note: c.note,
            source: 'AI Vision'
          }));
        } else if (traceStrong || (tracePossible && (!aiTop || !aiTop.identified))) {
          status = traceStrong ? 'identified' : 'likely';
          match = {
            title: topTrace.title,
            originalTitle: topTrace.originalTitle,
            category: 'Anime',
            subCategory: 'Exact Anime Frame Match',
            year: '',
            episodeOrScene: topTrace.episode,
            timestamp: topTrace.timestamp,
            confidence: topTrace.similarity,
            statusLabel: traceStrong ? 'Identified' : 'Possible Match',
            reasoning: `Matched directly against the trace.moe anime frame index with ${topTrace.similarity}% visual similarity${topTrace.timestamp ? ` at ${topTrace.timestamp}` : ''}.`,
            visualClues: [topTrace.episode, topTrace.timestamp].filter(Boolean),
            charactersOrActors: [],
            platformHint: '',
            engine: 'trace.moe',
            videoPreviewUrl: topTrace.videoPreviewUrl,
            sceneThumbUrl: topTrace.sceneThumbUrl,
            anilistId: topTrace.anilistId,
            isAdult: topTrace.isAdult
          };
          alternatives = traceCandidates.slice(1, 4).map((t) => ({
            title: t.title,
            originalTitle: t.originalTitle,
            category: 'Anime',
            year: '',
            confidence: t.similarity,
            note: [t.episode, t.timestamp].filter(Boolean).join(' · '),
            source: 'trace.moe'
          }));
        } else if (!hasVision) {
          // No AI key configured: try honest metadata/filename clue matching!
          const clues = cleanTitleClues(meta?.title, ...(meta?.ldJsonHints || []).map((h) => h.name), fileName, hint);
          if (clues.length) {
            const clueHit = await searchMetadataByClues(clues, category, cfg.tmdbKey);
            if (clueHit) {
              status = 'guess';
              match = {
                title: clueHit.verifiedTitle,
                originalTitle: clueHit.originalTitle,
                category: clueHit.category || 'Visual Media',
                subCategory: 'Matched from title/link metadata',
                year: clueHit.year,
                episodeOrScene: '',
                timestamp: '',
                confidence: 62,
                statusLabel: 'Metadata Match',
                reasoning: `Matched using title clues extracted from "${clues[0]}". Add a free Gemini API key in Settings to visually verify the actual frame.`,
                visualClues: clues.slice(0, 3),
                charactersOrActors: [],
                platformHint: meta?.platform || '',
                engine: `${clueHit.source} (metadata clue)`,
                videoPreviewUrl: '',
                sceneThumbUrl: '',
                anilistId: null,
                isAdult: false,
                preloadedMetadata: clueHit
              };
            }
          }
          if (!match) {
            needsVisionKey = true;
            status = 'needs_key';
            if (traceCandidates.length) {
              alternatives = traceCandidates.slice(0, 3).map((t) => ({
                title: t.title,
                originalTitle: t.originalTitle,
                category: 'Anime (low similarity)',
                year: '',
                confidence: t.similarity,
                note: 'Below 85% confidence — likely not an exact anime frame.',
                source: 'trace.moe'
              }));
            }
          }
        } else if (aiTop) {
          // AI ran and honestly reported unrecognized
          status = 'unrecognized';
          alternatives = aiTop.candidates.map((c) => ({
            title: c.title,
            originalTitle: c.originalTitle,
            category: c.category,
            year: c.year,
            confidence: c.confidence,
            note: c.note,
            source: 'AI Vision'
          }));
        }

        // Enrich matched result with official poster/synopsis/year/links
        let metadata = match?.preloadedMetadata || null;
        if (match && !metadata) {
          metadata = await enrichMetadata({
            title: match.title,
            category: match.category,
            anilistId: match.anilistId,
            tmdbKey: cfg.tmdbKey
          });
          if (metadata) {
            if (!match.year && metadata.year) match.year = metadata.year;
            if (!match.originalTitle && metadata.originalTitle) match.originalTitle = metadata.originalTitle;
            if (metadata.isAdult) match.isAdult = true;
            steps.push({ id: 'metadata', label: 'Database verification', status: 'done', detail: metadata.source });
          } else {
            steps.push({ id: 'metadata', label: 'Database verification', status: 'neutral', detail: 'No catalog entry' });
          }
        } else if (metadata) {
          steps.push({ id: 'metadata', label: 'Database verification', status: 'done', detail: metadata.source });
        }

        if (match) {
          delete match.preloadedMetadata;
        }

        const externalLinks = match
          ? buildExternalLinks({ title: match.title, category: match.category, metadata, platformHint: match.platformHint })
          : [];
        const reverseSearchLinks = buildReverseSearchLinks(sourceImageUrl || (rawUrl && detectImageUrl('', rawUrl) ? rawUrl : ''));

        return sendJson(res, 200, {
          ok: true,
          status,
          needsVisionKey,
          elapsedMs: Date.now() - startedAt,
          previewDataUrl,
          sourceImageUrl,
          sourceMeta: meta,
          match,
          metadata,
          alternatives,
          externalLinks,
          reverseSearchLinks,
          citations,
          unrecognizedNote: aiTop && !aiTop.identified ? aiTop.reasoning || 'Could not confidently identify this frame.' : '',
          steps,
          warnings
        });
      }

      // Static files
      if (req.method === 'GET' || req.method === 'HEAD') {
        return serveStaticFile(req, res, pathname);
      }

      return sendJson(res, 405, { error: 'Method Not Allowed' });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected server error.';
      const statusCode = /too large/i.test(message) ? 413 : /valid http|private|local|not allowed|invalid json|empty|svg/i.test(message) ? 400 : 500;
      return sendJson(res, statusCode, { ok: false, error: message });
    }
  });
}

function startServer() {
  loadEnvFile();
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);
  const server = createServer();

  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const hasGemini = Boolean(process.env.GEMINI_API_KEY);
    const hasOpenAi = Boolean(process.env.OPENAI_API_KEY);
    console.log('');
    console.log('  FrameFind is running');
    console.log(`  Local URL : http://${displayHost}:${port}`);
    console.log(`  Anime     : trace.moe (free, ready)`);
    console.log(`  AI Vision : ${hasGemini ? `Gemini (${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'})` : hasOpenAi ? `OpenAI-compatible (${process.env.OPENAI_MODEL || 'gpt-4o-mini'})` : 'Add GEMINI_API_KEY in Settings or .env'}`);
    console.log('');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer();
}
