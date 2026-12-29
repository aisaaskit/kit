# AGENTS.md — {{APP_NAME}}

## Hard Engineering Redlines

1. **Zero Login Wall & Edge SEO**: Public game portal, strategy guides, and companion solver pages MUST load immediately with zero login wall. `server/index.ts` enriches route `<title>`, `<meta name="description">`, `<link rel="canonical">`, `<meta name="robots">`, and JSON-LD at the edge before serving `dist/index.html`.
2. **Layered Indexability & No Soft-404**:
   - Guide pages (`/games/<slug>/`), solver pages (`/tools/<solverSlug>/`), index pages, and info pages are `index, follow` in production.
   - Thin gameplay shells (`/games/<slug>/play/`) MUST remain `noindex, follow` in production.
   - Unknown routes MUST return HTTP `404` with `noindex, nofollow`.
3. **SEO/GEO Component Parity**:
   - Keep exactly one `<h1>` per page and keep `<title>` within 60 characters.
   - Always drive visible FAQ `<details>` markup and `FAQPage` JSON-LD from the exact same data array (`@aisaaskit/kit/seo`).
   - Wrap dynamic slots (`ResultSpacer`) with `role="region"` and explicit `minHeight` to guarantee CLS = 0.
   - Maintain bidirectional `playNext` links in `content/games.json` (zero orphan islands).
4. **Single Source of Truth for Tracking**: Declare all game and solver funnel events in `shared/tracking.ts`. Never delete funnel-referenced events without updating `.aisaas/profile.yaml` and passing `aisaaskit project graph diff`.
5. **QA Traffic Isolation**: Client (`web/src/lib/tracker.ts`) and server (`POST /e`) tracking MUST isolate `utm_source=qa`, `internal=1`, and `X-AISaaS-QA: 1` as `is_internal: true`.
6. **Environment Isolation & Deploy Discipline**: Never share D1/R2/KV IDs between `sandbox` and `production`. Always run `aisaaskit project verify`, `aisaaskit project env check --env <env>`, and `aisaaskit project deploy plan --env <env>` before pushing.
