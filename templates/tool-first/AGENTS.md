# AGENTS.md — {{APP_NAME}}

## Hard Engineering Redlines

1. **Zero Login Wall & Edge SEO**: Public landing and tool pages MUST load immediately with zero login wall. `server/index.ts` enriches route `<title>`, `<meta name="description">`, `<link rel="canonical">`, and JSON-LD at the edge before serving `dist/index.html`.
2. **SEO/GEO Component Parity**:
   - Keep exactly one `<h1>` per page and keep `<title>` within 60 characters.
   - Always drive `FaqAccordion` visible `<details>` markup and `FAQPage` JSON-LD from the exact same data array (`@aisaaskit/kit/seo`).
   - Wrap asynchronous result containers in `ResultSpacer` with an explicit `minHeight` to prevent CLS.
   - Use native `<a href>` for internal links (`RelatedLinks`) and `<picture>` with explicit `width`/`height` (`ResponsivePicture`).
3. **Single Source of Truth for Tracking**: Declare all events in `shared/tracking.ts`. Never delete funnel-referenced events without updating `.aisaas/profile.yaml` and passing `aisaaskit project graph diff`.
4. **QA Traffic Isolation**: Client and server tracking MUST isolate `utm_source=qa`, `internal=1`, and `X-AISaaS-QA: 1` as `is_internal: true`.
5. **Environment Isolation & Deploy Discipline**: Never share D1/R2/KV IDs between `sandbox` and `production`. Always run `aisaaskit project verify`, `aisaaskit project env check --env <env>`, and `aisaaskit project deploy plan --env <env>` before pushing.
