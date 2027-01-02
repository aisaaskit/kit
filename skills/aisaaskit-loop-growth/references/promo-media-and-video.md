# Promo Media Factory, Preheat Admission & Deterministic Video-Gate (Level 3 Reference)

Load this reference during Loop 3 (`aisaaskit-loop-growth`) when capturing QA-isolated before/after visuals or rendering and auditing short-form promo videos (`9:16` Shorts/Reels or `16:9` demos).

## 1. QA-Isolated Visual Factory (`growth promote media`)
Produces 3-viewport screenshots, a `1280×720` before/after comparison, a 15s MP4/GIF clip, a `1200×630` OG card, and runs a deterministic leak check (blocks localhost URLs, test tokens, PII, or placeholder text). Always injects `utm_source=qa` + `X-AISaaS-QA: 1` and writes into `.aisaas/media/<project>/`:
```bash
aisaaskit growth promote media --project <id> --env production --json
aisaaskit growth promote media --url https://<domain> --project <id> --capture-before-after --dry-run --json
```

## 2. Pre-Shoot `preheat-handoff` Admission Gate
Before rendering or shooting a promo video, reject any `preheat-handoff.v1`/`v2` unless:
- `verification.overall_status === "verified"`;
- `live_url` is a public `https://` URL and `capture_target_url` carries `utm_source=qa` or `utm_source=internal`;
- `video_seed.hook_variants` has `>= 1` entry, `video_seed.key_numbers` is non-empty when supplied, and `video_seed.boundary_disclaimer` is non-empty.

## 3. Deterministic Video Render & Quality Gate (`growth promote video` / `video-gate`)
- **Preview & Render** (`H.264 / yuv420p / +faststart` MP4: `1080×1920` for `9:16`, `1280×720` for `16:9`, plus `poster.png`, 4-frame `contact-strip.png`, and `video-handoff.json`):
  ```bash
  aisaaskit growth promote video --handoff ./preheat-handoff.json --aspect 9:16 --dry-run --json
  aisaaskit growth promote video --handoff ./preheat-handoff.json --aspect 9:16 --render --json
  ```
- **Standalone 7-Check Video Gate** (`ffprobe` + FFmpeg `blackdetect` + optional `--require-audio` `volumedetect >= -55 dB`; exits `7` on failure: `file_exists_and_non_empty`, `video_stream_codec`, `resolution_and_aspect`, `duration_window`, `faststart_moov`, `no_black_frame_collapse`, `audio_track_check`):
  ```bash
  aisaaskit growth promote video-gate --file ./promo-9x16.mp4 --aspect 9:16 --extract-review-frames --json
  aisaaskit growth promote video-gate --file ./promo-16x9.mp4 --aspect 16:9 --handoff ./preheat-handoff.json --json
  ```

## 4. Spoiler-Free Blind Visual Audit Checklist
Review `poster.png` + `contact-strip.png` strictly in order without author spoilers before scheduling to `youtube` / `youtube_draft`:
1. **Title & Poster click-intent**: Clear value proposition in `<= 2s`.
2. **0–3s opening hook**: High-contrast frame 1; zero blank/logo stall.
3. **Before/After visual proof**: Concrete transformation in frames 2–3.
4. **Zero leaked tokens/PII/broken UI**: Zero `#gf_ticket=`, API keys, `undefined`/`NaN`/`TODO_REPLACE`.
5. **CTA, key numbers & boundary disclaimer parity**: Matches live landing page verbatim.
