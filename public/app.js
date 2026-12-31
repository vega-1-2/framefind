const STORAGE_SETTINGS = 'framefind_settings_v1';
const STORAGE_HISTORY = 'framefind_history_v1';
const MAX_HISTORY = 30;
const MAX_IMAGE_DIM = 1280;

const state = {
  backendOnline: false,
  isLoopback: false,
  serverEngines: {
    traceMoe: true,
    gemini: false,
    openai: false,
    tmdb: false,
    traceKey: false
  },
  serverDefaults: {
    geminiModel: 'gemini-3.5-flash-lite',
    enableGrounding: false,
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiModel: 'gpt-4o-mini'
  },
  settings: loadSettings(),
  history: loadHistory(),
  category: 'auto',
  selectedFile: null,
  selectedImageDataUrl: '',
  selectedMimeType: 'image/jpeg',
  selectedAspectNote: '',
  selectedFileName: '',
  isVideoMode: false,
  videoObjectUrl: '',
  currentResult: null,
  lastUploadedDataUrl: '',
  busy: false
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(url) {
  const s = String(url || '').trim();
  return /^https?:\/\//i.test(s) ? s : '#';
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_SETTINGS);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      geminiApiKey: String(parsed.geminiApiKey || ''),
      geminiModel: String(parsed.geminiModel || 'gemini-3.5-flash-lite'),
      enableGrounding: Boolean(parsed.enableGrounding),
      openaiApiKey: String(parsed.openaiApiKey || ''),
      openaiBaseUrl: String(parsed.openaiBaseUrl || 'https://api.openai.com/v1'),
      openaiModel: String(parsed.openaiModel || 'gpt-4o-mini'),
      tmdbApiKey: String(parsed.tmdbApiKey || ''),
      traceMoeKey: String(parsed.traceMoeKey || '')
    };
  } catch {
    return {
      geminiApiKey: '',
      geminiModel: 'gemini-3.5-flash-lite',
      enableGrounding: false,
      openaiApiKey: '',
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiModel: 'gpt-4o-mini',
      tmdbApiKey: '',
      traceMoeKey: ''
    };
  }
}

function saveSettingsLocal() {
  try {
    localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(state.settings));
  } catch {
    // Ignore storage quota issues
  }
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_HISTORY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveHistoryLocal() {
  try {
    localStorage.setItem(STORAGE_HISTORY, JSON.stringify(state.history.slice(0, MAX_HISTORY)));
  } catch {
    // If quota is tight, drop oldest entries and retry once
    state.history = state.history.slice(0, 10);
    try {
      localStorage.setItem(STORAGE_HISTORY, JSON.stringify(state.history));
    } catch {
      // Ignore
    }
  }
  updateHistoryBadge();
}

let toastTimer = null;
function showToast(msg) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function showError(msg) {
  const banner = $('#error-banner');
  const text = $('#error-text');
  text.textContent = msg;
  banner.hidden = false;
}

function clearError() {
  $('#error-banner').hidden = true;
}

function buildRequestHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (state.settings.geminiApiKey) headers['x-gemini-key'] = state.settings.geminiApiKey;
  if (state.settings.geminiModel) headers['x-gemini-model'] = state.settings.geminiModel;
  if (state.settings.enableGrounding) headers['x-gemini-grounding'] = 'true';
  if (state.settings.openaiApiKey) headers['x-openai-key'] = state.settings.openaiApiKey;
  if (state.settings.openaiBaseUrl) headers['x-openai-base-url'] = state.settings.openaiBaseUrl;
  if (state.settings.openaiModel) headers['x-openai-model'] = state.settings.openaiModel;
  if (state.settings.tmdbApiKey) headers['x-tmdb-key'] = state.settings.tmdbApiKey;
  if (state.settings.traceMoeKey) headers['x-trace-key'] = state.settings.traceMoeKey;
  return headers;
}

function hasVisionReady() {
  return Boolean(
    state.settings.geminiApiKey ||
    state.settings.openaiApiKey ||
    state.serverEngines.gemini ||
    state.serverEngines.openai
  );
}

async function checkBackendHealth() {
  try {
    const res = await fetch('/api/health', {
      method: 'GET',
      headers: buildRequestHeaders(),
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    if (data?.ok && data?.server === 'framefind') {
      state.backendOnline = true;
      state.isLoopback = Boolean(data.isLoopback);
      state.serverEngines = data.engines || state.serverEngines;
      state.serverDefaults = data.defaults || state.serverDefaults;
    } else {
      state.backendOnline = false;
    }
  } catch {
    state.backendOnline = false;
  }
  updateEngineUI();
}

function updateEngineUI() {
  const ready = hasVisionReady();
  const dot = $('#engine-status-dot');
  const label = $('#engine-status-label');
  const summary = $('#mode-summary');
  const setupBtn = $('#mode-setup-btn');

  if (ready) {
    dot.classList.add('ready');
    label.textContent = 'AI Ready';
    summary.textContent = state.backendOnline
      ? 'All engines active: Anime frame index + Universal AI Vision + URL link extraction.'
      : 'Browser mode active: Anime frame index + Direct Gemini Vision.';
    setupBtn.textContent = 'Engine settings';
  } else {
    dot.classList.remove('ready');
    label.textContent = 'Setup';
    summary.textContent = state.backendOnline
      ? 'Free anime scene matching & link clues are active.'
      : 'Static mode: Free anime scene matching is active.';
    setupBtn.textContent = 'Enable Movies & Short Dramas →';
  }

  // Update settings dialog chips
  const list = $('#dialog-engine-list');
  if (list) {
    const chips = [
      { label: 'trace.moe Anime Index', on: true },
      { label: state.backendOnline ? 'URL Frame Extractor' : 'Direct URL Links (Server needed)', on: state.backendOnline },
      { label: 'Gemini Vision', on: Boolean(state.settings.geminiApiKey || state.serverEngines.gemini) },
      { label: 'OpenAI-Compatible', on: Boolean(state.settings.openaiApiKey || state.serverEngines.openai) },
      { label: 'TMDB Posters', on: Boolean(state.settings.tmdbApiKey || state.serverEngines.tmdb) }
    ];
    list.innerHTML = chips
      .map((c) => `<span class="engine-chip${c.on ? ' on' : ''}">${escapeHtml(c.label)}</span>`)
      .join('');
  }

  const persistRow = $('#persist-env-row');
  if (persistRow) {
    persistRow.hidden = !(state.backendOnline && state.isLoopback);
  }
}

function updateHistoryBadge() {
  const badge = $('#history-count');
  if (!badge) return;
  if (state.history.length > 0) {
    badge.textContent = String(state.history.length);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function switchView(viewName) {
  const showHistory = viewName === 'history';
  $('#view-identify').hidden = showHistory;
  $('#view-history').hidden = !showHistory;
  $('#nav-identify').classList.toggle('active', !showHistory);
  $('#nav-history').classList.toggle('active', showHistory);
  if (showHistory) renderHistory();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setCategory(cat) {
  state.category = cat;
  $$('.cat-tab').forEach((btn) => {
    const active = btn.dataset.category === cat;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}

function describeAspect(w, h) {
  if (!w || !h) return '';
  const ratio = w / h;
  if (ratio <= 0.72) return `${w}×${h} portrait/vertical frame (common for short dramas, Reels, or Shorts)`;
  if (ratio >= 1.95) return `${w}×${h} cinematic ultrawide frame (common for feature films)`;
  if (ratio >= 1.5 && ratio <= 1.85) return `${w}×${h} widescreen 16:9 frame`;
  return `${w}×${h} frame`;
}

function formatSeconds(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

async function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that image file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Unsupported or corrupted image file.'));
      img.onload = () => {
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        const maxSide = Math.max(w, h);
        let scale = 1;
        if (maxSide > MAX_IMAGE_DIM) scale = MAX_IMAGE_DIM / maxSide;
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.87);
        resolve({
          dataUrl,
          mimeType: 'image/jpeg',
          width: w,
          height: h,
          resizedWidth: cw,
          resizedHeight: ch
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function makeSmallThumb(dataUrl, maxDim = 220) {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return '';
  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => resolve('');
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.72));
    };
    img.src = dataUrl;
  });
}

function captureCurrentVideoFrame() {
  const video = $('#preview-video');
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  let w = video.videoWidth;
  let h = video.videoHeight;
  const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.87),
    mimeType: 'image/jpeg',
    aspectNote: describeAspect(w, h),
    spec: `${w}×${h} · ${formatSeconds(video.currentTime)}`
  };
}

function clearSelectedMedia() {
  if (state.videoObjectUrl) {
    URL.revokeObjectURL(state.videoObjectUrl);
    state.videoObjectUrl = '';
  }
  state.selectedFile = null;
  state.selectedImageDataUrl = '';
  state.selectedAspectNote = '';
  state.selectedFileName = '';
  state.isVideoMode = false;
  $('#file-input').value = '';
  $('#camera-input').value = '';
  $('#preview-image').hidden = false;
  $('#preview-image').removeAttribute('src');
  const vid = $('#preview-video');
  vid.hidden = true;
  vid.removeAttribute('src');
  vid.load();
  $('#video-scrubber-bar').hidden = true;
  $('#drop-preview').hidden = true;
  $('#drop-empty').hidden = false;
}

async function handleSelectedFile(file) {
  clearError();
  if (!file) return;

  if (file.type.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.name)) {
    clearSelectedMedia();
    state.isVideoMode = true;
    state.selectedFile = file;
    state.selectedFileName = file.name || 'clip.mp4';
    state.videoObjectUrl = URL.createObjectURL(file);

    const video = $('#preview-video');
    $('#preview-image').hidden = true;
    video.hidden = false;
    video.src = state.videoObjectUrl;
    $('#drop-empty').hidden = true;
    $('#drop-preview').hidden = false;
    $('#preview-filename').textContent = state.selectedFileName;
    $('#preview-spec').textContent = 'Loading clip…';

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const slider = $('#video-frame-slider');
      slider.max = String(Math.max(0.1, dur));
      const initialTime = dur > 1 ? Math.min(dur * 0.2, 8) : 0;
      slider.value = String(initialTime);
      video.currentTime = initialTime;
      $('#video-time-label').textContent = formatSeconds(initialTime);
      $('#preview-spec').textContent = `${video.videoWidth}×${video.videoHeight} · ${formatSeconds(dur)}`;
      $('#video-scrubber-bar').hidden = dur <= 0;
    };
    return;
  }

  if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name)) {
    showError('Please select an image screenshot (JPG, PNG, WebP) or short video clip (MP4, WebM).');
    return;
  }

  try {
    clearSelectedMedia();
    const processed = await compressImageFile(file);
    state.selectedFile = file;
    state.selectedImageDataUrl = processed.dataUrl;
    state.selectedMimeType = processed.mimeType;
    state.selectedFileName = file.name || 'screenshot.jpg';
    state.selectedAspectNote = describeAspect(processed.width, processed.height);

    $('#preview-image').src = processed.dataUrl;
    $('#preview-image').hidden = false;
    $('#preview-video').hidden = true;
    $('#preview-filename').textContent = state.selectedFileName;
    $('#preview-spec').textContent = `${processed.width}×${processed.height}`;
    $('#drop-empty').hidden = true;
    $('#drop-preview').hidden = false;
    $('#url-input').value = '';
  } catch (err) {
    showError(err.message || 'Could not load that image.');
  }
}

function setProgressVisible(visible, activeStep = 'input', title = 'Analyzing frame…') {
  const stage = $('#progress-stage');
  stage.hidden = !visible;
  if (!visible) return;
  $('#progress-title').textContent = title;
  const order = ['input', 'trace', 'vision', 'metadata'];
  const activeIdx = order.indexOf(activeStep);
  $$('#progress-steps li').forEach((li) => {
    const idx = order.indexOf(li.dataset.step);
    li.classList.remove('active', 'done');
    if (idx < activeIdx) li.classList.add('done');
    else if (idx === activeIdx) li.classList.add('active');
  });
}

async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}

// Static GitHub Pages fallback (runs directly in browser if no Node server is detected)
async function analyzeInBrowserStatic({ imageDataUrl, url, hint, category }) {
  const startedAt = Date.now();
  const warnings = ['Running in browser-only static mode. For webpage link scraping and saved .env keys, run FrameFind via Termux.'];
  const steps = [];
  let traceCandidates = [];

  if (imageDataUrl && (category === 'auto' || category === 'anime')) {
    try {
      const blob = await dataUrlToBlob(imageDataUrl);
      const form = new FormData();
      form.append('image', blob, 'frame.jpg');
      const headers = {};
      if (state.settings.traceMoeKey) headers['x-trace-key'] = state.settings.traceMoeKey;
      const r = await fetch('https://api.trace.moe/search?anilistInfo&cutBorders=2', { method: 'POST', body: form, headers });
      const data = await r.json();
      if (Array.isArray(data.result)) {
        traceCandidates = data.result.slice(0, 4).map((it) => {
          const ani = it.anilist && typeof it.anilist === 'object' ? it.anilist : {};
          const title = ani.title?.english || ani.title?.romaji || ani.title?.native || String(it.filename || 'Unknown');
          const sim = Math.round((Number(it.similarity) || 0) * 1000) / 10;
          return {
            title,
            originalTitle: ani.title?.native || '',
            anilistId: ani.id || null,
            similarity: sim,
            episode: it.episode ? `Episode ${it.episode}` : '',
            timestamp: typeof it.from === 'number' ? formatSeconds(it.from) : '',
            videoPreviewUrl: it.video ? `${it.video}${it.video.includes('?') ? '&' : '?'}mute` : '',
            sceneThumbUrl: it.image || '',
            isAdult: Boolean(ani.isAdult)
          };
        });
      }
      steps.push({ id: 'trace', label: 'Anime scene index', status: 'done', detail: traceCandidates[0] ? `${traceCandidates[0].similarity}%` : 'No hits' });
    } catch {
      steps.push({ id: 'trace', label: 'Anime scene index', status: 'warn', detail: 'Unavailable' });
    }
  }

  let match = null;
  let status = 'needs_key';
  let needsVisionKey = true;

  if (state.settings.geminiApiKey && imageDataUrl) {
    try {
      const base64 = imageDataUrl.split(',')[1];
      const model = state.settings.geminiModel || 'gemini-3.5-flash-lite';
      const prompt = `Identify this exact movie, anime, short drama (ReelShort/DramaBox/etc.), K-drama, C-drama, TV series, or visual media frame. User category: ${category}. User hint: ${hint || 'none'}. Respond ONLY with JSON: {"identified":true,"title":"","originalTitle":"","category":"Movie|Anime|Short Drama|TV Series|K-Drama|C-Drama|Other","year":"","episodeOrScene":"","confidence":80,"statusLabel":"Identified","charactersOrActors":[],"platformHint":"","reasoning":"","visualClues":[],"candidates":[]}`;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': state.settings.geminiApiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: base64 } }, { text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      });
      const json = await res.json();
      const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const parsed = JSON.parse(text.replace(/```(?:json)?|```/g, '').trim());
      if (parsed.identified && parsed.title) {
        needsVisionKey = false;
        status = parsed.confidence >= 85 ? 'identified' : parsed.confidence >= 60 ? 'likely' : 'guess';
        match = { ...parsed, engine: `Gemini (${model})`, videoPreviewUrl: '', sceneThumbUrl: '', timestamp: '', isAdult: false };
      } else {
        needsVisionKey = false;
        status = 'unrecognized';
      }
      steps.push({ id: 'vision', label: 'AI visual analysis', status: 'done', detail: model });
    } catch (err) {
      warnings.push(`Direct Gemini call failed: ${err.message}`);
    }
  }

  if (!match && traceCandidates[0] && traceCandidates[0].similarity >= 87) {
    const top = traceCandidates[0];
    needsVisionKey = false;
    status = top.similarity >= 90 ? 'identified' : 'likely';
    match = {
      title: top.title,
      originalTitle: top.originalTitle,
      category: 'Anime',
      year: '',
      episodeOrScene: top.episode,
      timestamp: top.timestamp,
      confidence: top.similarity,
      statusLabel: top.similarity >= 90 ? 'Identified' : 'Possible Match',
      reasoning: `Matched via trace.moe anime frame index at ${top.similarity}% similarity.`,
      visualClues: [top.episode, top.timestamp].filter(Boolean),
      charactersOrActors: [],
      platformHint: '',
      engine: 'trace.moe',
      videoPreviewUrl: top.videoPreviewUrl,
      sceneThumbUrl: top.sceneThumbUrl,
      anilistId: top.anilistId,
      isAdult: top.isAdult
    };
  }

  let metadata = null;
  if (match && (match.category === 'Anime' || match.anilistId)) {
    try {
      const q = match.anilistId
        ? `query ($id: Int) { Media(id: $id, type: ANIME) { title { english romaji native } description(asHtml: false) episodes seasonYear genres averageScore coverImage { extraLarge large } siteUrl idMal } }`
        : `query ($search: String) { Media(search: $search, type: ANIME) { title { english romaji native } description(asHtml: false) episodes seasonYear genres averageScore coverImage { extraLarge large } siteUrl idMal } }`;
      const r = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, variables: match.anilistId ? { id: Number(match.anilistId) } : { search: match.title } })
      });
      const m = (await r.json())?.data?.Media;
      if (m) {
        metadata = {
          source: 'AniList',
          posterUrl: m.coverImage?.extraLarge || m.coverImage?.large || '',
          synopsis: String(m.description || '').replace(/<[^>]+>/g, '').slice(0, 420),
          genres: (m.genres || []).slice(0, 4),
          rating: m.averageScore ? `${(m.averageScore / 10).toFixed(1)}/10` : '',
          episodes: m.episodes ? `${m.episodes} ep` : '',
          externalUrl: m.siteUrl || '',
          malUrl: m.idMal ? `https://myanimelist.net/anime/${m.idMal}` : ''
        };
        if (m.seasonYear && !match.year) match.year = String(m.seasonYear);
      }
    } catch {
      // Ignore metadata error in static mode
    }
  }

  const qEnc = match ? encodeURIComponent(`${match.title} ${match.category || ''}`.trim()) : '';
  const reverseEnc = url && /^https?:\/\//i.test(url) ? encodeURIComponent(url) : '';
  return {
    ok: true,
    status,
    needsVisionKey,
    elapsedMs: Date.now() - startedAt,
    previewDataUrl: imageDataUrl,
    match,
    metadata,
    alternatives: traceCandidates.slice(match ? 1 : 0, 4).map((t) => ({
      title: t.title,
      originalTitle: t.originalTitle,
      category: 'Anime',
      year: '',
      confidence: t.similarity,
      note: [t.episode, t.timestamp].filter(Boolean).join(' · ')
    })),
    externalLinks: match
      ? [
          ...(metadata?.externalUrl ? [{ label: 'AniList', url: metadata.externalUrl }] : []),
          ...(metadata?.malUrl ? [{ label: 'MyAnimeList', url: metadata.malUrl }] : []),
          { label: 'Google', url: `https://www.google.com/search?q=${qEnc}` }
        ]
      : [],
    reverseSearchLinks: [
      { label: 'Google Lens', url: reverseEnc ? `https://lens.google.com/uploadbyurl?url=${reverseEnc}` : 'https://lens.google.com/' },
      { label: 'Yandex Images', url: reverseEnc ? `https://yandex.com/images/search?rpt=imageview&url=${reverseEnc}` : 'https://yandex.com/images/' },
      { label: 'SauceNAO', url: reverseEnc ? `https://saucenao.com/search.php?url=${reverseEnc}` : 'https://saucenao.com/' }
    ],
    citations: [],
    steps,
    warnings
  };
}

async function runAnalysis() {
  if (state.busy) return;
  clearError();

  let imageDataUrl = state.selectedImageDataUrl;
  let aspectNote = state.selectedAspectNote;
  const rawUrl = $('#url-input').value.trim();
  const hint = $('#hint-input').value.trim();

  if (state.isVideoMode) {
    const snapped = captureCurrentVideoFrame();
    if (!snapped) {
      showError('Video frame is still loading. Wait a moment or scrub to a clear frame.');
      return;
    }
    imageDataUrl = snapped.dataUrl;
    aspectNote = snapped.aspectNote;
    state.selectedImageDataUrl = snapped.dataUrl;
  }

  if (!imageDataUrl && !rawUrl) {
    showError('Upload an image or video clip, paste a screenshot, or enter a link first.');
    return;
  }

  if (!imageDataUrl && rawUrl && !/^https?:\/\//i.test(rawUrl)) {
    showError('Please enter a full link starting with https:// or http://');
    return;
  }

  state.busy = true;
  state.lastUploadedDataUrl = imageDataUrl || '';
  const btn = $('#btn-identify');
  btn.disabled = true;
  btn.querySelector('.btn-label').textContent = 'Analyzing…';
  $('#results-stage').hidden = true;
  $('#showcase-strip').hidden = true;
  setProgressVisible(true, 'input', imageDataUrl ? 'Inspecting frame…' : 'Fetching link preview…');

  const progressTimer1 = setTimeout(() => setProgressVisible(true, 'trace', 'Checking anime scene index…'), 550);
  const progressTimer2 = setTimeout(() => setProgressVisible(true, 'vision', hasVisionReady() ? 'Running AI visual recognition…' : 'Matching link & frame clues…'), 1450);

  try {
    let data;
    if (state.backendOnline) {
      const payload = {
        imageBase64: imageDataUrl || undefined,
        mimeType: state.selectedMimeType || 'image/jpeg',
        url: !imageDataUrl ? rawUrl : undefined,
        hint,
        category: state.category,
        aspectNote,
        fileName: state.selectedFileName || undefined,
        enableGrounding: state.settings.enableGrounding
      };
      const res = await fetch('/api/analyze', {
        method: 'POST',
        headers: buildRequestHeaders(),
        body: JSON.stringify(payload)
      });
      data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Server error (${res.status})`);
      }
    } else {
      data = await analyzeInBrowserStatic({ imageDataUrl, url: rawUrl, hint, category: state.category });
    }

    clearTimeout(progressTimer1);
    clearTimeout(progressTimer2);
    setProgressVisible(true, 'metadata', 'Finalizing verified details…');
    await new Promise((r) => setTimeout(r, 120));
    setProgressVisible(false);

    state.currentResult = data;
    if (data.previewDataUrl) state.lastUploadedDataUrl = data.previewDataUrl;
    renderResults(data);

    if (data.match?.title) {
      const thumbSource = data.metadata?.posterUrl || state.lastUploadedDataUrl;
      const thumb = thumbSource?.startsWith('data:') ? await makeSmallThumb(thumbSource) : thumbSource;
      addToHistory({
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        title: data.match.title,
        category: data.match.category || 'Visual Media',
        year: data.match.year || '',
        confidence: data.match.confidence || 0,
        thumb: thumb || '',
        data
      });
    }
  } catch (err) {
    clearTimeout(progressTimer1);
    clearTimeout(progressTimer2);
    setProgressVisible(false);
    $('#showcase-strip').hidden = false;
    showError(err.message || 'Analysis failed. Please try again.');
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.querySelector('.btn-label').textContent = 'Identify';
  }
}

function addToHistory(entry) {
  // Keep entry compact (avoid storing full multi-MB base64 inside history payload)
  const compactData = {
    ...entry.data,
    previewDataUrl: entry.data.previewDataUrl?.startsWith('data:') ? '' : entry.data.previewDataUrl
  };
  state.history.unshift({ ...entry, data: compactData });
  state.history = state.history.slice(0, MAX_HISTORY);
  saveHistoryLocal();
}

function renderResults(data) {
  const stage = $('#results-stage');
  stage.hidden = false;

  const { match, metadata, alternatives = [], externalLinks = [], reverseSearchLinks = [], citations = [], warnings = [], steps = [] } = data;
  const uploadedPreview = state.lastUploadedDataUrl || data.previewDataUrl || data.sourceImageUrl || '';

  let html = '';

  if (match && match.title) {
    const statusClass =
      data.status === 'identified' ? '' :
      data.status === 'likely' ? 'likely' :
      data.status === 'guess' ? 'guess' : 'warn';

    const conf = Math.max(0, Math.min(100, Math.round(Number(match.confidence) || 0)));
    const confClass = conf >= 80 ? '' : conf >= 55 ? 'mid' : 'low';

    const hasPoster = Boolean(metadata?.posterUrl);
    const hasVideo = Boolean(match.videoPreviewUrl);
    const hasFrame = Boolean(uploadedPreview);

    const facts = [];
    if (match.year) facts.push(`<span><strong>${escapeHtml(match.year)}</strong></span>`);
    if (match.episodeOrScene) facts.push(`<span>${escapeHtml(match.episodeOrScene)}</span>`);
    if (match.timestamp) facts.push(`<span class="mono">${escapeHtml(match.timestamp)}</span>`);
    if (metadata?.episodes) facts.push(`<span>${escapeHtml(metadata.episodes)}</span>`);
    if (metadata?.runtime) facts.push(`<span>${escapeHtml(metadata.runtime)}</span>`);
    if (metadata?.rating) facts.push(`<span>★ ${escapeHtml(metadata.rating)}</span>`);
    if (match.platformHint || metadata?.studio) facts.push(`<span>${escapeHtml(match.platformHint || metadata.studio)}</span>`);

    const clueTags = [
      ...(metadata?.genres || []),
      ...(match.charactersOrActors || []).map((a) => `Cast: ${a}`),
      ...(match.visualClues || [])
    ].filter(Boolean).slice(0, 8);

    const defaultVisual = hasPoster ? 'poster' : hasVideo ? 'video' : hasFrame ? 'frame' : 'none';

    html += `
      <article class="result-card">
        <div class="result-visual-col">
          <div class="poster-frame${match.isAdult ? ' blurred' : ''}" id="result-poster-frame">
            ${renderResultVisual(defaultVisual, metadata?.posterUrl, match.videoPreviewUrl, uploadedPreview, match.title)}
            ${match.isAdult ? `
              <div class="adult-overlay" id="adult-overlay">
                <span>18+ / NSFW title flagged by AniList</span>
                <button type="button" class="btn-secondary" id="btn-reveal-adult">Show preview</button>
              </div>
            ` : ''}
          </div>
          ${(Number(hasPoster) + Number(hasVideo) + Number(hasFrame)) > 1 ? `
            <div class="media-switch-row" role="tablist" aria-label="Switch preview image">
              ${hasPoster ? `<button type="button" class="media-switch-btn${defaultVisual === 'poster' ? ' active' : ''}" data-visual="poster">Poster</button>` : ''}
              ${hasVideo ? `<button type="button" class="media-switch-btn${defaultVisual === 'video' ? ' active' : ''}" data-visual="video">Scene Clip</button>` : ''}
              ${hasFrame ? `<button type="button" class="media-switch-btn${defaultVisual === 'frame' ? ' active' : ''}" data-visual="frame">Your Frame</button>` : ''}
            </div>
          ` : ''}
        </div>

        <div class="result-info-col">
          <div class="result-eyebrow-row">
            <span class="result-category">${escapeHtml([match.category, match.subCategory].filter(Boolean).join(' · '))}</span>
            <span class="status-label ${statusClass}">${escapeHtml(match.statusLabel || 'Match')}</span>
          </div>

          <div class="result-title-group">
            <h2>${escapeHtml(match.title)}</h2>
            ${match.originalTitle && match.originalTitle !== match.title
              ? `<p class="result-original">${escapeHtml(match.originalTitle)}</p>`
              : ''}
          </div>

          <div class="confidence-row">
            <div class="confidence-track" aria-hidden="true">
              <div class="confidence-fill ${confClass}" style="width:${conf}%"></div>
            </div>
            <span class="confidence-text">${conf}% confidence · ${escapeHtml(match.engine || '')}</span>
          </div>

          ${facts.length ? `<div class="meta-facts">${facts.join('')}</div>` : ''}

          ${metadata?.synopsis ? `<p class="result-synopsis">${escapeHtml(metadata.synopsis)}</p>` : ''}

          ${match.reasoning ? `<p class="result-reasoning">${escapeHtml(match.reasoning)}</p>` : ''}

          ${clueTags.length ? `
            <div class="clue-tags">
              ${clueTags.map((t) => `<span class="clue-tag">${escapeHtml(t)}</span>`).join('')}
            </div>
          ` : ''}

          <div class="result-actions">
            <button type="button" class="btn-primary" id="btn-copy-title" data-copy-title="${escapeHtml(match.title)}">Copy title</button>
            ${externalLinks.map((l) => `
              <a class="btn-secondary" href="${safeHref(l.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.label)} ↗</a>
            `).join('')}
            <button type="button" class="btn-ghost" id="btn-new-search">New search</button>
          </div>

          ${citations.length ? `
            <div class="citations-row">
              <span>Sources:</span>
              ${citations.map((c) => `<a href="${safeHref(c.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.title)}</a>`).join('')}
            </div>
          ` : ''}
        </div>
      </article>
    `;
  } else if (data.needsVisionKey) {
    html += `
      <div class="callout-panel">
        <h2>Enable universal recognition</h2>
        <p>
          The free anime frame index did not find a high-confidence anime match for this frame.
          To accurately identify <strong>Movies, Short Dramas (ReelShort, DramaBox), K-Dramas, C-Dramas, TV Series, Comics, and Games</strong>,
          paste a free Google AI Studio Gemini API key in Settings — or use one of the reverse image engines below.
        </p>
        <div class="result-actions">
          <button type="button" class="btn-primary" id="btn-open-settings-cta">Add free Gemini key</button>
          <button type="button" class="btn-secondary" id="btn-new-search">Try another frame</button>
        </div>
      </div>
    `;
  } else {
    html += `
      <div class="callout-panel">
        <h2>No confident match found</h2>
        <p>${escapeHtml(data.unrecognizedNote || 'This frame was too ambiguous to verify with high confidence. Try a clearer frame showing faces, subtitles, or a title card, or add a one-line clue.')}</p>
        <div class="result-actions">
          <button type="button" class="btn-primary" id="btn-new-search">Try another frame</button>
        </div>
      </div>
    `;
  }

  if (alternatives.length) {
    html += `
      <div class="sub-section">
        <h3 class="section-eyebrow">${match ? 'Other Possible Matches' : 'Weak / Unverified Candidates'}</h3>
        <div class="alt-list">
          ${alternatives.map((alt) => `
            <div class="alt-row">
              <div>
                <div class="alt-title">${escapeHtml(alt.title)}${alt.year ? ` <span class="mono" style="color:var(--ink-muted);font-weight:400">(${escapeHtml(alt.year)})</span>` : ''}</div>
                <div class="alt-note">${escapeHtml([alt.category, alt.note].filter(Boolean).join(' · '))}</div>
              </div>
              <div class="alt-right">
                ${alt.confidence ? `<span class="alt-score">${Math.round(alt.confidence)}%</span>` : ''}
                <a class="reverse-link" href="${safeHref(`https://www.google.com/search?q=${encodeURIComponent(`${alt.title} ${alt.category || ''}`.trim())}`)}" target="_blank" rel="noopener noreferrer">Search ↗</a>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  if (reverseSearchLinks.length) {
    html += `
      <div class="sub-section">
        <h3 class="section-eyebrow">Cross-Check With Reverse Image Engines</h3>
        <div class="reverse-strip">
          ${uploadedPreview?.startsWith('data:image/') ? `<button type="button" class="reverse-link" id="btn-copy-image">Copy frame for paste</button>` : ''}
          ${reverseSearchLinks.map((l) => `
            <a class="reverse-link" href="${safeHref(l.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.label)} ↗</a>
          `).join('')}
        </div>
      </div>
    `;
  }

  if (warnings.length) {
    html += `<p class="warnings-note">${warnings.map((w) => escapeHtml(w)).join(' · ')}</p>`;
  }

  if (steps.length) {
    html += `
      <div class="trace-bar">
        ${steps.map((s) => `<span class="${s.status === 'done' ? 'ok' : ''}">${escapeHtml(s.label)}: ${escapeHtml(s.detail || s.status)}</span>`).join('')}
        ${data.elapsedMs ? `<span>${(data.elapsedMs / 1000).toFixed(2)}s</span>` : ''}
      </div>
    `;
  }

  stage.innerHTML = html;

  // Bind dynamic result interactions
  stage.querySelectorAll('.media-switch-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      stage.querySelectorAll('.media-switch-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const frame = $('#result-poster-frame');
      if (!frame) return;
      const overlay = frame.querySelector('#adult-overlay');
      frame.innerHTML = renderResultVisual(
        btn.dataset.visual,
        metadata?.posterUrl,
        match?.videoPreviewUrl,
        uploadedPreview,
        match?.title
      );
      if (overlay) frame.appendChild(overlay);
    });
  });

  $('#btn-reveal-adult')?.addEventListener('click', () => {
    $('#result-poster-frame')?.classList.remove('blurred');
    $('#adult-overlay')?.remove();
  });

  $('#btn-copy-title')?.addEventListener('click', async (e) => {
    const title = e.currentTarget.dataset.copyTitle || '';
    try {
      await navigator.clipboard.writeText(title);
      showToast(`Copied "${title}"`);
    } catch {
      showToast('Copy blocked — select the title manually.');
    }
  });

  $('#btn-copy-image')?.addEventListener('click', async () => {
    try {
      if (!uploadedPreview.startsWith('data:image/')) return;
      const img = new Image();
      img.src = uploadedPreview;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast('Frame copied — paste inside Google Lens or Yandex.');
    } catch {
      showToast('Browser blocked image copy. Save or upload directly.');
    }
  });

  $('#btn-open-settings-cta')?.addEventListener('click', openSettingsDialog);
  $('#btn-new-search')?.addEventListener('click', () => {
    stage.hidden = true;
    $('#showcase-strip').hidden = false;
    clearSelectedMedia();
    $('#url-input').value = '';
    $('#hint-input').value = '';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  stage.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderResultVisual(kind, posterUrl, videoUrl, frameUrl, title) {
  if (kind === 'video' && videoUrl && /^https?:\/\//i.test(videoUrl)) {
    return `<video src="${safeHref(videoUrl)}" autoplay loop muted playsinline controls referrerpolicy="no-referrer"></video>`;
  }
  if (kind === 'poster' && posterUrl && /^https?:\/\//i.test(posterUrl)) {
    return `<img src="${safeHref(posterUrl)}" alt="${escapeHtml(title || 'Poster')}" referrerpolicy="no-referrer" />`;
  }
  if (kind === 'frame' && frameUrl) {
    return `<img src="${frameUrl.startsWith('data:image/') ? frameUrl : safeHref(frameUrl)}" alt="Uploaded frame" referrerpolicy="no-referrer" />`;
  }
  return `<div class="poster-placeholder">No poster available</div>`;
}

function renderHistory() {
  const listEl = $('#history-list');
  const query = ($('#history-search')?.value || '').trim().toLowerCase();
  const filtered = state.history.filter((item) => {
    if (!query) return true;
    return `${item.title} ${item.category} ${item.year}`.toLowerCase().includes(query);
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div class="history-empty">${state.history.length ? 'No saved matches filter your search.' : 'No identifications yet. Upload a screenshot or paste a link to begin.'}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((item) => {
      const dateStr = new Date(item.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const thumbSrc = item.thumb && (item.thumb.startsWith('data:image/') || /^https?:\/\//i.test(item.thumb)) ? item.thumb : './assets/icon.svg';
      return `
        <div class="history-row" data-id="${escapeHtml(item.id)}">
          <img class="history-thumb" src="${thumbSrc}" alt="" referrerpolicy="no-referrer" />
          <div class="history-info">
            <div class="history-title">${escapeHtml(item.title)}</div>
            <div class="history-meta">${escapeHtml([item.category, item.year, item.confidence ? `${Math.round(item.confidence)}%` : '', dateStr].filter(Boolean).join(' · '))}</div>
          </div>
          <div class="alt-right">
            <button type="button" class="btn-secondary btn-reopen" data-id="${escapeHtml(item.id)}">View</button>
            <button type="button" class="btn-ghost danger-text btn-del-hist" data-id="${escapeHtml(item.id)}" aria-label="Delete history item">Remove</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.btn-reopen').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = state.history.find((h) => h.id === btn.dataset.id);
      if (!found?.data) return;
      state.lastUploadedDataUrl = found.thumb || '';
      switchView('identify');
      $('#showcase-strip').hidden = true;
      renderResults(found.data);
    });
  });

  listEl.querySelectorAll('.btn-del-hist').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.history = state.history.filter((h) => h.id !== btn.dataset.id);
      saveHistoryLocal();
      renderHistory();
    });
  });
}

function openSettingsDialog() {
  updateEngineUI();
  $('#cfg-gemini-key').value = state.settings.geminiApiKey;
  $('#cfg-gemini-model').value = state.settings.geminiModel || state.serverDefaults.geminiModel || 'gemini-3.5-flash-lite';
  $('#cfg-grounding').checked = Boolean(state.settings.enableGrounding);
  $('#cfg-openai-key').value = state.settings.openaiApiKey;
  $('#cfg-openai-base').value = state.settings.openaiBaseUrl || 'https://api.openai.com/v1';
  $('#cfg-openai-model').value = state.settings.openaiModel || 'gpt-4o-mini';
  $('#cfg-tmdb-key').value = state.settings.tmdbApiKey;
  $('#cfg-trace-key').value = state.settings.traceMoeKey;
  $('#cfg-save-server').checked = false;
  $('#settings-dialog').showModal();
}

function bindEvents() {
  // Navigation
  $('#brand-home').addEventListener('click', (e) => {
    e.preventDefault();
    switchView('identify');
  });
  $('#nav-identify').addEventListener('click', () => switchView('identify'));
  $('#nav-history').addEventListener('click', () => switchView('history'));
  $('#nav-settings').addEventListener('click', openSettingsDialog);
  $('#footer-settings').addEventListener('click', openSettingsDialog);
  $('#mode-setup-btn').addEventListener('click', openSettingsDialog);

  const openTermux = () => $('#termux-dialog').showModal();
  $('#nav-termux').addEventListener('click', openTermux);
  $('#footer-termux').addEventListener('click', openTermux);

  // Close dialogs
  $$('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });
  $$('dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
  });

  // Category tabs & showcase quick-picks
  $$('.cat-tab').forEach((tab) => {
    tab.addEventListener('click', () => setCategory(tab.dataset.category));
  });
  $$('.showcase-item').forEach((card) => {
    card.addEventListener('click', () => {
      setCategory(card.dataset.pickCat || 'auto');
      $('#drop-well').focus();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  // File / camera upload triggers
  const dropWell = $('#drop-well');
  const fileInput = $('#file-input');
  const cameraInput = $('#camera-input');

  $('#btn-choose-file').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  $('#btn-camera').addEventListener('click', (e) => {
    e.stopPropagation();
    cameraInput.click();
  });
  dropWell.addEventListener('click', (e) => {
    if (state.selectedFile || e.target.closest('button, input, video')) return;
    fileInput.click();
  });
  dropWell.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === dropWell && !state.selectedFile) {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.[0]) handleSelectedFile(fileInput.files[0]);
  });
  cameraInput.addEventListener('change', () => {
    if (cameraInput.files?.[0]) handleSelectedFile(cameraInput.files[0]);
  });

  $('#btn-clear-media').addEventListener('click', (e) => {
    e.stopPropagation();
    clearSelectedMedia();
  });

  // Drag & drop
  ['dragenter', 'dragover'].forEach((evt) => {
    dropWell.addEventListener(evt, (e) => {
      e.preventDefault();
      dropWell.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropWell.addEventListener(evt, (e) => {
      e.preventDefault();
      dropWell.classList.remove('dragover');
    });
  });
  dropWell.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) handleSelectedFile(file);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    if (!e.target.closest('#drop-well')) {
      e.preventDefault();
      const file = e.dataTransfer?.files?.[0];
      if (file) handleSelectedFile(file);
    }
  });

  // Global clipboard screenshot paste (Ctrl+V)
  window.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        handleSelectedFile(file);
        showToast('Screenshot pasted — ready to identify.');
      }
    }
  });

  // Video scrubber
  $('#video-frame-slider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    const video = $('#preview-video');
    if (Number.isFinite(val)) {
      video.currentTime = val;
      $('#video-time-label').textContent = formatSeconds(val);
    }
  });

  // URL paste button
  $('#btn-paste-url').addEventListener('click', async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        $('#url-input').value = text;
        clearSelectedMedia();
        showToast('Link pasted.');
      }
    } catch {
      showToast('Paste permission blocked — long-press or press Ctrl+V in the box.');
    }
  });

  // Optional hint toggle
  $('#hint-toggle').addEventListener('click', () => {
    const panel = $('#hint-panel');
    const expanded = panel.hidden;
    panel.hidden = !expanded;
    $('#hint-toggle').setAttribute('aria-expanded', String(expanded));
    if (expanded) $('#hint-input').focus();
  });

  // Dismiss error
  $('#error-dismiss').addEventListener('click', clearError);

  // Submit form
  $('#analyze-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runAnalysis();
  });

  // History actions
  $('#history-search').addEventListener('input', renderHistory);
  $('#btn-clear-history').addEventListener('click', () => {
    state.history = [];
    saveHistoryLocal();
    renderHistory();
    showToast('History cleared.');
  });

  // Settings submit
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    state.settings = {
      geminiApiKey: $('#cfg-gemini-key').value.trim(),
      geminiModel: $('#cfg-gemini-model').value,
      enableGrounding: $('#cfg-grounding').checked,
      openaiApiKey: $('#cfg-openai-key').value.trim(),
      openaiBaseUrl: $('#cfg-openai-base').value.trim() || 'https://api.openai.com/v1',
      openaiModel: $('#cfg-openai-model').value.trim() || 'gpt-4o-mini',
      tmdbApiKey: $('#cfg-tmdb-key').value.trim(),
      traceMoeKey: $('#cfg-trace-key').value.trim()
    };
    saveSettingsLocal();

    if ($('#cfg-save-server').checked && state.backendOnline && state.isLoopback) {
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            geminiApiKey: state.settings.geminiApiKey,
            geminiModel: state.settings.geminiModel,
            geminiEnableGrounding: state.settings.enableGrounding,
            openaiApiKey: state.settings.openaiApiKey,
            openaiBaseUrl: state.settings.openaiBaseUrl,
            openaiModel: state.settings.openaiModel,
            tmdbApiKey: state.settings.tmdbApiKey,
            traceMoeKey: state.settings.traceMoeKey
          })
        });
        if (!res.ok) throw new Error('Could not save .env');
        showToast('Saved locally & to Termux .env.');
      } catch {
        showToast('Saved in browser; server .env write failed.');
      }
    } else {
      showToast('Settings saved.');
    }

    await checkBackendHealth();
    $('#settings-dialog').close();
  });

  $('#btn-clear-keys').addEventListener('click', () => {
    state.settings = {
      geminiApiKey: '',
      geminiModel: 'gemini-3.5-flash-lite',
      enableGrounding: false,
      openaiApiKey: '',
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiModel: 'gpt-4o-mini',
      tmdbApiKey: '',
      traceMoeKey: ''
    };
    saveSettingsLocal();
    $('#cfg-gemini-key').value = '';
    $('#cfg-openai-key').value = '';
    $('#cfg-tmdb-key').value = '';
    $('#cfg-trace-key').value = '';
    $('#cfg-grounding').checked = false;
    updateEngineUI();
    showToast('Browser keys cleared.');
  });

  // Termux command copy buttons
  $$('.copy-cmd-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent.trim());
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
      } catch {
        showToast('Copy blocked — long-press command text.');
      }
    });
  });
}

// Init
updateHistoryBadge();
bindEvents();
checkBackendHealth();
