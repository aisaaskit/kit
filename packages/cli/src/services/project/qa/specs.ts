import type { CommandSpec } from '@aisaaskit/contracts'
import { WALKTHROUGH_GOTO_TIMEOUT_MS } from './types.js'

export const QA_SMOKE_SPEC: CommandSpec = {
  id: 'project.qa.smoke',
  path: ['project', 'qa', 'smoke'],
  summary: 'Run QA-tagged HTTP smoke check (HTTP 200, canonical, title<=60, noindex, SSR words>=60, FAQ JSON-LD parity, favicon)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      url: { type: 'string', description: 'Target URL to smoke check (auto-tagged with utm_source=qa; auto-resolved from releases/config/app links)' },
      file: { type: 'string', description: 'Optional local HTML file for offline smoke check' },
      dir: { type: 'string', description: 'Project directory for auto-resolving target URL (defaults to cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      'allow-noindex': { type: 'boolean', description: 'Allow noindex (defaults to true for --env sandbox unless explicitly set false)' },
      paths: { type: 'string', description: 'Comma-separated relative paths to smoke-check against base URL (e.g. "/,/pricing,/checklist")' },
      'all-pages': { type: 'boolean', description: 'Automatically discover and smoke-check all public page:* routes from AppGraph' },
      sitemap: { type: 'boolean', description: 'Discover and smoke-check all HTML pages from <origin>/sitemap.xml' },
      'sitemap-url': { type: 'string', description: 'Explicit sitemap.xml URL or local file path to smoke-check' },
      'max-pages': { type: 'number', description: 'Maximum pages to smoke-check when using --sitemap / --sitemap-url (default: 100, max: 500)' },
      serve: { type: 'boolean', description: 'Automatically boot an isolated local wrangler dev server (with local D1 migrations & cleanup) for the check' },
      'no-build': { type: 'boolean', description: 'Skip automatic rebuild when dist/ is missing or stale before --serve' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      status_code: { type: 'number' },
      passed: { type: 'boolean' },
      checks: { type: 'array' },
      metrics: { type: 'object' },
      total_pages: { type: 'number' },
      failed_pages: { type: 'number' },
      network_failures: { type: 'number' },
      sitemap_url: { type: 'string' },
      sitemap_discovered_count: { type: 'number' },
      pages: { type: 'array' },
      skipped_non_html_paths: { type: 'array', items: { type: 'string' } },
      skipped_dynamic_paths: { type: 'array', items: { type: 'string' } },
      stale_dist_detected: { type: 'boolean' },
      rebuilt_stale_dist: { type: 'boolean' },
      stale_files_sample: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying a live or rendered public page meets HTTP, SEO, SSR word count, favicon, and FAQ JSON-LD parity'],
  avoidWhen: [],
  examples: [
    'aisaaskit project qa smoke --url https://example.com --json',
    'aisaaskit project qa smoke --url https://example.com --paths "/,/pricing" --json',
    'aisaaskit project qa smoke --project my-app --env production --sitemap --max-pages 100 --json',
    'aisaaskit project qa smoke --serve --all-pages --json',
    'aisaaskit project qa smoke --project my-app --env sandbox --all-pages --json',
    'aisaaskit project qa smoke --project my-app --env production --json',
    'aisaaskit project qa smoke --file ./dist/index.html --json',
  ],
}

export const QA_WALKTHROUGH_SPEC: CommandSpec = {
  id: 'project.qa.walkthrough',
  path: ['project', 'qa', 'walkthrough'],
  summary: 'Run full or AppGraph-targeted (--affected-by) journey walkthrough verification, with optional headless Playwright browser audit (--browser)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      'affected-by': {
        type: 'string',
        description: 'Base graph.json path, or "latest"/"remote" to fetch the last deployed AppGraph from AISaaS Console',
      },
      url: { type: 'string', description: 'Optional live base URL to probe during walkthrough' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      journey: { type: 'string', description: 'Execute a trusted project tests/*.mjs with --browser on localhost. Reads AISAAS_JOURNEY_URL and prints JSON steps [{ id, passed }].' },
      browser: { type: 'boolean', description: 'Run real headless Playwright Chromium walkthrough against --url (or --serve)' },
      routes: {
        type: 'string',
        description:
          'Comma-separated route paths to scope walkthrough strictly to those routes (e.g. "/copilot,/pricing"); bypasses full-site --all-pages enumeration',
      },
      route: {
        type: 'string',
        description: 'Alias for --routes (single or comma-separated route path(s), repeatable)',
      },
      paths: {
        type: 'string',
        description: 'Alias for --routes (comma-separated route paths for targeted fast re-check, e.g. --paths /copilot,/tools/solver)',
      },
      path: {
        type: 'string',
        description: 'Alias for --routes (single or comma-separated route path(s), repeatable)',
      },
      'all-pages': {
        type: 'boolean',
        description:
          'Visit and audit every public AppGraph page:* route plus any existing /login, /billing, /account routes (role: auth) in headless Chromium',
      },
      'sample-dynamic': {
        type: 'boolean',
        description:
          'Audit core conversion, auth, and top-level static pages plus 1 representative sample per dynamic route pattern (e.g. /games/:slug, /guides/:slug) to accelerate multi-page walkthroughs',
      },
      'key-pages': {
        type: 'boolean',
        description:
          'Audit key conversion routes (/, /pricing, /account when present) with CLS <= 0.1 gate and offending DOM selector attribution',
      },
      serve: { type: 'boolean', description: 'Automatically boot an isolated local wrangler dev server (with local D1 migrations & cleanup) for the check' },
      'skip-business-journey': {
        type: 'boolean',
        description: 'Opt out of automatically executing tests/business.mjs during --serve walkthrough runs',
      },
      'skip-mcp-probe': {
        type: 'boolean',
        description: 'Opt out of automatically executing runMcpComplianceProbe when mcp-server capability is declared',
      },
      'skip-zero-js': {
        type: 'boolean',
        description: 'Opt out of zero-JS pre-hydration FOUC check (javaScriptEnabled: false) during --browser walkthrough',
      },
      'auth-cookie': {
        type: 'string',
        description: 'Optional Cookie header (e.g. "aisaas_session=tok_123") injected into BrowserContext to audit authenticated /account and /billing UI',
      },
      'auth-session': {
        type: 'boolean',
        description: 'Seed an isolated local D1 test session during --serve to automatically audit logged-in /account and /billing UI',
      },
      'no-build': { type: 'boolean', description: 'Skip automatic rebuild when dist/ is missing or stale before --serve' },
      'screenshot-dir': { type: 'string', description: 'Directory for walkthrough screenshots (defaults to <dir>/.aisaas/walkthrough)' },
      'screenshots-dir': {
        type: 'string',
        description: 'Directory to save desktop-<slug>.png and mobile-<slug>.png PNG screenshots for each audited page in --browser mode',
      },
      viewport: { type: 'string', description: 'Desktop viewport WxH (defaults to 1280x800; mobile check runs at 390x844)' },
      'before-click': {
        type: 'string',
        description:
          'Optional CSS selector(s) to click after page load/settle and before screenshots/DOM assertions (comma-separated or repeatable)',
      },
      'before-wait-ms': {
        type: 'number',
        description: 'Milliseconds to wait after each --before-click action (default: 300, clamped 0..5000)',
      },
      'timeout-ms': {
        type: 'number',
        description: `Per-request HTTP and Playwright page.goto timeout in milliseconds (default: ${WALKTHROUGH_GOTO_TIMEOUT_MS})`,
      },
      mode: {
        type: 'string',
        enum: ['full', 'capture-only', 'reeval'],
        description:
          'Walkthrough mode: "full" (default capture + evaluate), "capture-only" (seal immutable capture_manifest.json evidence bundle without gate pass), or "reeval" (offline zero-browser re-evaluation of --bundle-dir)',
      },
      'bundle-dir': {
        type: 'string',
        description:
          'Directory to write (in full/capture-only mode) or read (in reeval mode) sealed capture_manifest.json evidence bundle and blind_review_packet.json',
      },
      'probe-4state': {
        type: 'boolean',
        description:
          'Exercise 1-click sample -> loading during-frames -> deliverable screenshot and scan for generic template microcopy during --browser walkthrough',
      },
      'allow-prod-write': {
        type: 'boolean',
        description:
          'Explicitly permit write/mutation steps during --env production walkthroughs (otherwise stopped safely as PROD_GUARD_STOPPED -> unverified)',
      },
      'upload-artifacts': {
        type: 'boolean',
        description:
          'Explicitly opt in to uploading redacted walkthrough summary and up to 8 priority screenshots to the matched Console environment (default: false; local runs never implicitly upload to Console)',
      },
      'console-env': {
        type: 'string',
        enum: ['sandbox', 'production'],
        description:
          'Explicit Console destination environment for --upload-artifacts (must match --env; never silently defaults to production)',
      },
      'critique-receipt': {
        type: 'string',
        description:
          'Path to an 8-Dimension independent blind critique JSON receipt to validate against the sealed capture_manifest.json in --bundle-dir (blocks author self-review and scores < 4/5 as P1)',
      },
      'author-session-id': {
        type: 'string',
        description:
          'Author/generator session ID used with --critique-receipt to reject author self-review (AUTHOR_SELF_REVIEW_FORBIDDEN)',
      },
      'author-agent-id': {
        type: 'string',
        description:
          'Author/generator agent ID used with --critique-receipt to reject author self-review (AUTHOR_SELF_REVIEW_FORBIDDEN)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      project_id: { type: ['string', 'null'] },
      env: { type: ['string', 'null'] },
      release_id: { type: ['string', 'null'] },
      commit_sha: { type: ['string', 'null'] },
      build_digest: { type: ['string', 'null'] },
      executed_at: { type: 'string' },
      targeted: { type: 'boolean' },
      required: { type: 'number' },
      passed: { type: 'number' },
      failed: { type: 'number' },
      skipped: { type: 'number' },
      mode: { type: 'string', enum: ['full', 'capture-only', 'reeval'] },
      bundle_dir: { type: 'string' },
      pass_summary: { type: 'object' },
      evidence_bundle: { type: 'object' },
      bundle_evaluation: { type: 'object' },
      blind_critique: { type: 'object' },
      verification_scope: { type: 'string' },
      runtime_verified: { type: 'boolean' },
      browser_verified: { type: 'boolean' },
      screenshots_count: { type: 'number' },
      evidence: { type: 'object' },
      decision_scope: { type: 'object' },
      remote_applied: { type: 'boolean' },
      artifact_upload: { type: 'object' },
      affected_node_ids: { type: 'array' },
      selected_routes: { type: 'array', items: { type: 'string' } },
      rerun_command: { type: 'string' },
      finding_ids: { type: 'array' },
      findings: { type: 'array' },
      evidence_refs: { type: 'array' },
      r2_artifact_refs: { type: 'array', items: { type: 'string' } },
      journeys: { type: 'array' },
      browser_evidence: { type: 'object' },
      visual_layout_checks: { type: 'array' },
      warning_summary: { type: 'array' },
      machine_endpoint_checks: { type: 'array' },
      mcp_probe: { type: 'object' },
      authenticated: { type: 'boolean' },
      checks: { type: 'array' },
      before_click_actions: { type: 'array' },
      before_click_summary: { type: 'object' },
      skipped_non_html_paths: { type: 'array', items: { type: 'string' } },
      skipped_dynamic_paths: { type: 'array', items: { type: 'string' } },
      sampled_dynamic: { type: 'boolean' },
      sampled_dynamic_patterns: { type: 'array' },
      omitted_dynamic_sample_paths: { type: 'array', items: { type: 'string' } },
      stale_dist_detected: { type: 'boolean' },
      rebuilt_stale_dist: { type: 'boolean' },
      stale_files_sample: { type: 'array' },
      stale_dist_warning: { type: 'string' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'medium',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Executing journey acceptance checks or targeted regression walkthroughs after code changes'],
  avoidWhen: [],
  examples: [
    'aisaaskit project qa walkthrough --project my-app --json',
    'aisaaskit project qa walkthrough --affected-by latest --env sandbox --json',
    'aisaaskit project qa walkthrough --dir ./my-app --url https://example.com --browser --all-pages --viewport 1280x800 --json',
    'aisaaskit project qa walkthrough --serve --browser --routes /copilot,/pricing --json',
    'aisaaskit project qa walkthrough --serve --browser --all-pages --json',
    'aisaaskit project qa walkthrough --serve --browser --all-pages --sample-dynamic --json',
    'aisaaskit project qa walkthrough --serve --browser --before-click "button[data-demo],.accept-cookies" --before-wait-ms 500 --json',
  ],
}

export const QA_SEO_SPEC: CommandSpec = {
  id: 'project.qa.seo',
  path: ['project', 'qa', 'seo'],
  summary:
    'Audit a project directory or live URL (--url) for 2026 SEO & GEO readiness checks (0-100 score & A+..F grade, max-image-preview:large, SERP thumbnail, AI crawlers, llms.txt, Answer Capsule/table, hreflang/image sitemap)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Optional live URL to probe (fetches HTML + /robots.txt + /llms.txt + /sitemap.xml)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for live URL noindex policy (auto-inferred when omitted)' },
      'allow-noindex': { type: 'boolean', description: 'Explicitly allow noindex during live URL SEO/GEO probe' },
      'strict-bing': {
        type: 'boolean',
        default: false,
        description:
          'Enforce Bing dual permanent verification (/BingSiteAuth.xml + msvalidate.01) as a blocking error even on standalone external --url audits',
      },
      'sample-sitemap': {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description:
          'Sample N secondary/dynamic routes from /sitemap.xml for canonical, msvalidate.01, AnswerCard top-30%, and /llms-full.txt checks',
      },
      'all-pages': {
        type: 'boolean',
        default: false,
        description:
          'Audit all same-origin routes discovered in /sitemap.xml (up to 50) plus /llms-full.txt',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      url: { type: 'string' },
      passed: { type: 'boolean' },
      score: { type: 'number' },
      grade: { type: 'string', enum: ['A+', 'A', 'B', 'C', 'D', 'F'] },
      total: { type: 'number' },
      passed_count: { type: 'number' },
      failed_count: { type: 'number' },
      checks: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying SEO/GEO compliance of templates, application directories, and live production URLs'],
  avoidWhen: [],
  examples: [
    'aisaaskit project qa seo --json',
    'aisaaskit project qa seo --project my-app --json',
    'aisaaskit project qa seo --dir ./templates/tool-first --json',
    'aisaaskit project qa seo --url https://example.com/ --json',
  ],
}

export const QA_MCP_SPEC: CommandSpec = {
  id: 'project.qa.mcp',
  path: ['project', 'qa', 'mcp'],
  summary: 'Probe a Hosted MCP Streamable HTTP endpoint for JSON-RPC 2.0 compliance (initialize, notifications with/without id, tools/prompts/resources lists, ping, and unauth call safety)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolves https://<linked-domain>/api/mcp when --url is omitted)' },
      dir: { type: 'string', description: 'Optional project directory for persisting .aisaas/state/qa-mcp-<env>.json evidence receipt (defaults to cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target environment for evidence receipt classification (auto-inferred from --url when omitted)' },
      url: { type: 'string', description: 'Hosted MCP endpoint URL (e.g. https://my-app.com/api/mcp)' },
      tool: { type: 'string', description: 'Optional specific tool name for the read-only unauthenticated tools/call probe (defaults to first tool from tools/list)' },
      'skip-auth-probe': { type: 'boolean', description: 'Skip the unauthenticated tools/call probe' },
      'registry-slug': { type: 'string', description: 'Optional canonical Official MCP Registry reverse-DNS slug to verify alignment (e.g. com.my-app/my-app-mcp)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      passed: { type: 'boolean' },
      protocol_version: { type: ['string', 'null'] },
      server_name: { type: ['string', 'null'] },
      registry_slug: { type: ['string', 'null'] },
      tools_count: { type: 'number' },
      tools: { type: 'array', items: { type: 'string' } },
      checks: { type: 'array' },
      latency_ms: { type: 'number' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying a Hosted MCP Server complies with JSON-RPC 2.0 and MCP Streamable HTTP before or after deploy'],
  avoidWhen: [],
  examples: [
    'aisaaskit project qa mcp --url https://my-app.com/api/mcp --json',
    'aisaaskit project qa mcp --project my-app --json',
    'aisaaskit project qa mcp --url https://my-app.com/api/mcp --skip-auth-probe --json',
  ],
}

export const QA_PRICING_PARITY_SPEC: CommandSpec = {
  id: 'project.qa.pricing_parity',
  path: ['project', 'qa', 'pricing-parity'],
  summary: 'Audit live pricing, developer API/MCP, and extension pages for contradictory free/paid plan claims',
  inputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Project root directory (defaults to current working directory)' },
      project: { type: 'string', description: 'Target project ID (resolves domain from linked apps)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target environment for automatic URL resolution (reads releases.json / wrangler.jsonc)',
      },
      url: { type: 'string', description: 'Explicit site origin (e.g. https://my-app.com)' },
      serve: {
        type: 'boolean',
        description: 'Start an ephemeral local preview server for --dir and audit pricing parity against it',
      },
      'no-build': {
        type: 'boolean',
        description: 'Skip automatic dist rebuild when using --serve',
      },
      pages: {
        type: 'string',
        description: 'Comma-separated page paths to audit (default: /pricing,/developers,/extension)',
      },
      'forbidden-prices': {
        type: 'string',
        description: 'Comma-separated legacy prices forbidden on /pricing and /llms.txt (e.g. "$19/mo,$49/mo")',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      passed: { type: 'boolean' },
      pages_checked: { type: 'array' },
      findings: { type: 'array' },
    },
  },
  effects: { local: 'none', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['qa.run'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Verifying pricing table, developer docs, and extension copy stay consistent after tier or quota changes'],
  avoidWhen: [],
  examples: [
    'aisaaskit project qa pricing-parity --project my-app --json',
    'aisaaskit project qa pricing-parity --dir . --env sandbox --json',
    'aisaaskit project qa pricing-parity --dir . --serve --json',
    'aisaaskit project qa pricing-parity --url https://my-app.com --pages /pricing,/developers,/extension --json',
  ],
}
