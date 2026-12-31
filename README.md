# FrameFind

Identify **movies, anime, short dramas (ReelShort, DramaBox, ShortMax), K-dramas, C-dramas, TV series, comics, music videos, and games** from an uploaded image, screenshot, short video clip, or web link.

Built with **zero npm dependencies** so it runs straight on **Android Termux**, Linux, macOS, and Windows in seconds — with no `npm install` bloat or native compilation errors.

## Features

- **Universal Input**: Drag & drop images, upload screenshots, use your phone camera, press `Ctrl+V` to paste a screenshot, pick a frame from `.mp4`/`.webm`/`.mov` clips with a built-in scrubber, or paste a direct image / YouTube / webpage link.
- **Anime Exact Scene Match (Free, No Key Required)**: Searches `trace.moe` with automatic black-border removal, returning exact episode, timestamp, similarity score, AniList metadata, and a looping muted scene clip preview.
- **Universal AI Vision (Movies, Short Dramas, TV, Web Series, Anything Visual)**: Supports **Gemini API** (free tier available via Google AI Studio) — or any **OpenAI-compatible Vision API** (OpenAI, OpenRouter, Groq) — inspecting faces, character designs, subtitles, watermarks, platform logos, and vertical `9:16` framing clues.
- **Live Metadata Verification**: Automatically verifies recognized titles against **AniList**, **Jikan (MyAnimeList)**, **TVMaze**, **iTunes Catalog**, **Wikipedia**, and optional **TMDB** for official posters, release year, synopsis, ratings, genres, and watch links.
- **Smart Link & Clue Extraction**: Safely fetches direct images, YouTube oEmbed/thumbnails, and webpage `og:image` / JSON-LD metadata with built-in SSRF protection.
- **Honest Confidence & Reverse Search Fallback**: Clearly distinguishes high-confidence matches from guesses, never fakes results, and provides instant links for Google Lens, Yandex Images, SauceNAO, IQDB, and TinEye.
- **Device-Private History & PWA**: Saves past matches locally in your browser and supports Android Chrome **Add to Home screen**.

---

## Run on Android with Termux

1. Open **Termux** and install `git` + `nodejs`:

```bash
pkg update -y && pkg install -y git nodejs
```

2. Clone this repository and start FrameFind:

```bash
git clone https://github.com/YOUR_USERNAME/framefind.git
cd framefind
bash termux-start.sh
```

3. Open in Chrome on your phone:

```
http://127.0.0.1:3000
```

> Tip: Tap **Menu → Add to Home screen** in Chrome to use FrameFind like an app while Termux runs it.

---

## Unlock Full Movie & Short Drama Recognition

Anime frame recognition (`trace.moe`) works immediately with **no API key**.

For **movies, short dramas, K-dramas, C-dramas, live-action clips, comics, and heavily edited anime frames**, add a free **Gemini API key**:

1. Create a free key at [Google AI Studio](https://aistudio.google.com/apikey).
2. Either:
   - Click **Setup** in the FrameFind header, paste your key, and click **Save Settings** (optionally tick *Also save keys to local Termux `.env` file*), **or**
   - Edit `.env` in the `framefind` folder:

```env
GEMINI_API_KEY=your_key_here
GEMINI_MODEL=gemini-3.5-flash-lite
```

### Optional Environment Variables

See `.env.example` for all supported options:

| Variable | Purpose |
| --- | --- |
| `HOST` / `PORT` | Bind address & port (defaults to `127.0.0.1:3000` for privacy) |
| `GEMINI_API_KEY` | Universal multimodal recognition (recommended) |
| `GEMINI_MODEL` | Default `gemini-3.5-flash-lite` (also supports `gemini-3.6-flash`, `gemini-3.8-flash`) |
| `GEMINI_ENABLE_GROUNDING` | Set `true` to enable Google Search grounding (billing-enabled keys) |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | Optional OpenAI-compatible vision provider |
| `TMDB_API_KEY` | Optional richer movie/TV posters and ratings |
| `TRACE_MOE_KEY` | Optional higher `trace.moe` quota |

---

## Run Tests

```bash
npm test
```

## Security Notes

- The server binds to `127.0.0.1` by default so other devices on public Wi-Fi cannot access your Termux instance or API keys.
- `.env` is gitignored and never returned by `/api/health`.
- Saving `.env` via `POST /api/config` is restricted strictly to loopback requests.
- Remote URL fetching blocks private/loopback/link-local IPs, credentials in URLs, unsafe redirects, and oversized payloads.

## License

MIT
