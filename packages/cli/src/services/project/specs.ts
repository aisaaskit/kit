import type { CommandSpec } from '@aisaaskit/contracts'
import { MANAGED_MODULE_IDS } from './managed-modules.js'

export const APP_INIT_SPEC: CommandSpec = {
  id: 'project.init',
  path: ['project', 'init'],
  summary: 'Scaffold a standard Cloudflare Workers + D1 project from an official template (tool-first or game-portal)',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Application name (positional)' },
      template: { type: 'string', enum: ['tool-first', 'game-portal'], default: 'tool-first' },
      dir: { type: 'string', description: 'Destination directory (defaults to ./<slug>)' },
      domain: { type: 'string', description: 'Optional production domain' },
      'sandbox-domain': {
        type: 'string',
        description:
          'Optional sandbox domain override (e.g. my-tool-sandbox.account.workers.dev for pre-domain-purchase sandbox validation; defaults to sandbox.<domain> or <slug>-sandbox.<account>.workers.dev)',
      },
      minimal: {
        type: 'boolean',
        default: false,
        description:
          'Scaffold a lean Cloudflare Worker + React + Vite site without demo commerce, billing, workspace, jobs, or database boilerplate (tool-first template)',
      },
      with: {
        type: 'string',
        description:
          'Optional comma-separated capabilities or extractor modules to scaffold (e.g. billing,credits,email,agent,extractors)',
      },
      theme: {
        type: 'string',
        enum: ['studio-slate', 'warm-craft', 'dev-emerald', 'arcade-atlas'],
        description:
          'Optional vertical design token preset applied to globals.css and inline critical .ssr-shell CSS (studio-slate | warm-craft | dev-emerald | arcade-atlas)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      template: { type: 'string' },
      theme: { type: 'string' },
      minimal: { type: 'boolean' },
      dir: { type: 'string' },
      domain: { type: 'string' },
      sandbox_domain: { type: 'string' },
      files_created: { type: 'number' },
      graph_digest: { type: 'string' },
      git_initialized: { type: 'boolean' },
      git_init_command: { type: 'string' },
      extractors: { type: 'object' },
      setup_steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            command: { type: 'string' },
            required_for: { type: 'string' },
            satisfied: { type: 'boolean' },
          },
        },
      },
      verification_order: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            command: { type: 'string' },
            category: { type: 'string' },
            optional: { type: 'boolean' },
          },
        },
      },
      next_steps: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Bootstrapping a new standalone Cloudflare Worker + React + Vite + Hono AISaaS product'],
  avoidWhen: ['Onboarding an existing repository (use `aisaaskit project adopt`)'],
  examples: [
    'aisaaskit project init my-tool --template tool-first --dir /tmp/my-tool --json',
    'aisaaskit project init my-docs --template tool-first --minimal --dir /tmp/my-docs --json',
    'aisaaskit project init my-tool --template tool-first --with extractors --dir /tmp/my-tool --json',
  ],
}

export const APP_ADOPT_SPEC: CommandSpec = {
  id: 'project.adopt',
  path: ['project', 'adopt'],
  summary:
    'Adopt an existing repository into AISaaS (defaults to current directory, or `--dir <path>`) or migrate an ejected kit module back onto @aisaaskit/kit (`<module> [--dry-run|--apply]`)',
  inputSchema: {
    type: 'object',
    properties: {
      module: {
        type: 'string',
        enum: [...MANAGED_MODULE_IDS],
        description:
          'Managed SDK module to adopt (also accepted as first positional: commerce, tracking-server, tracking-browser, billing-ui, ai-meter, shield, email, flags, ssrf, telemetry-lite). Omit for whole-repo adoption.',
      },
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: {
        type: 'string',
        default: '.',
        description: 'Path to repository (defaults to current working directory `.`)',
      },
      apply: {
        type: 'boolean',
        description:
          'For module adoption: replace unmodified template copies with the thin kit wiring (preview only without --apply)',
      },
      diff: {
        type: 'boolean',
        description:
          'For module adoption: output compact unified diff hunks between local ejected implementation files and the CLI template baseline',
      },
      'write-lock': {
        type: 'boolean',
        description: 'Write an initial aisaas.lock if missing (enabled automatically in non-dry-run whole-repo adopt)',
      },
      tier1: {
        type: 'boolean',
        description:
          'Non-invasive Tier-1 adoption for legacy Astro/multi-Worker repos: scaffold aisaas.config.ts, .aisaas/profile.yaml, aisaas.lock, and @aisaaskit/core + @aisaaskit/kit dependencies without rewriting existing Worker/billing runtimes',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      dir: { type: 'string' },
      dry_run: { type: 'boolean' },
      tier: { type: 'string' },
      detected: { type: 'object' },
      gaps: { type: 'array' },
      warnings: { type: 'array' },
      tier1_actions: { type: 'array' },
      modified_files: { type: 'array' },
      module: { type: 'string' },
      status: { type: 'string', enum: ['managed', 'ejected', 'absent'] },
      kit_subpath: { type: 'string' },
      can_apply: { type: 'boolean' },
      applied: { type: 'boolean' },
      blockers: { type: 'array' },
      steps: { type: 'array' },
      diff_hunks: { type: 'array' },
      hook_points: { type: 'array', items: { type: 'string' } },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: [
    'Progressively onboarding an existing site (e.g. my-app) without breaking existing code',
    'Migrating an ejected commerce/tracking/billing-ui template copy back onto @aisaaskit/kit (`aisaaskit project adopt <module> --dry-run`)',
  ],
  avoidWhen: ['Creating a brand new project from scratch (use `aisaaskit project init`)'],
  examples: [
    'npx aisaaskit project adopt',
    'aisaaskit project adopt --dry-run --json',
    'aisaaskit project adopt --dir ./existing-site --tier1 --dry-run --json',
    'aisaaskit project adopt --dir ./existing-site --tier1 --json',
    'aisaaskit project adopt commerce --dry-run --json',
    'aisaaskit project adopt billing-ui --dir ./my-app --apply --json',
  ],
}

export const APP_INSPECT_SPEC: CommandSpec = {
  id: 'project.inspect',
  path: ['project', 'inspect'],
  summary: 'Inspect project configuration, routes, tracking events, database tables, server/jobs/, and AppGraph summary',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      graph_digest: { type: 'string' },
      counts: { type: 'object' },
      job_count: { type: 'number' },
      jobs: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Getting a structured snapshot of an AISaaS project structure and declared background jobs'],
  avoidWhen: [],
  examples: ['aisaaskit project inspect --dir ./my-app --json', 'aisaaskit project inspect --project my-app --json'],
}

export const APP_UPGRADE_SPEC: CommandSpec = {
  id: 'project.upgrade',
  path: ['project', 'upgrade'],
  summary: 'Check SDK dual-line version compliance, upgrade @aisaaskit/core & @aisaaskit/kit, and optionally report heartbeat to Control Plane',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      target: { type: 'string', description: 'Target SDK version (defaults to policy recommended)' },
      policy: { type: 'string', description: 'Optional path to a custom version-policy.json' },
      apply: { type: 'boolean', description: 'Apply changes to package.json and aisaas.lock (preview only without --apply)' },
      migrate: {
        type: 'boolean',
        description:
          'When upgrading from <0.4.0 to >=0.4.0, automatically add split v0.4 packages and rewrite removed v0.3 subpath imports',
      },
      install: {
        type: 'boolean',
        description: 'When used with --apply, run package manager install to refresh node_modules immediately',
      },
      security: {
        type: 'boolean',
        description: 'Focus on missing SDK security patches and refresh aisaas.lock with one-command remediation',
      },
      report: {
        type: 'boolean',
        description: 'Report project SDK/CLI version compliance heartbeat to Control Plane',
      },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target Control Plane environment when --report is enabled',
      },
      url: { type: 'string', description: 'Optional Control Plane base URL override for --report' },
      token: { type: 'string', description: 'Optional Control Plane bearer token override for --report' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      target_version: { type: 'string' },
      applied: { type: 'boolean' },
      package_changes: { type: 'array' },
      breaking_migration: { type: 'object' },
      migration_applied: { type: 'object' },
      schema_check_mode: { type: 'string', enum: ['definition'] },
      missing_template_migrations: { type: 'array' },
      satisfied_by_custom_migrations: { type: 'array', items: { type: 'string' } },
      customized_starter_tables: { type: 'array', items: { type: 'string' } },
      ignored_template_tables: { type: 'array', items: { type: 'string' } },
      missing_template_schema_objects: {
        type: 'object',
        properties: {
          tables: { type: 'array', items: { type: 'string' } },
          indexes: { type: 'array', items: { type: 'string' } },
        },
      },
      changed_template_schema_objects: {
        type: 'object',
        properties: {
          changed_tables: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                table: { type: 'string' },
                missing_columns: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          changed_indexes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                index: { type: 'string' },
                expected_table: { type: 'string' },
                expected_columns: { type: 'array', items: { type: 'string' } },
                actual_table: { type: ['string', 'null'] },
                actual_columns: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      missing_unique_constraints: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            table: { type: 'string' },
            column: { type: 'string' },
            reason: { type: 'string' },
            recommended_sql: { type: 'string' },
          },
        },
      },
      drifted_template_migrations: { type: 'array', items: { type: 'string' } },
      managed_modules: {
        type: 'object',
        description: 'Per-module status summary: { managed: [], ejected: [], absent: [] }',
      },
      ejected_modules: {
        type: 'array',
        description: 'Ejected (copied) template modules that will NOT receive SDK fixes automatically via upgrade',
        items: {
          type: 'object',
          properties: {
            module: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            loc: { type: 'integer' },
            customized: { type: 'boolean' },
            missing_fixes: { type: 'array' },
            message: { type: 'string' },
            adopt_hint: { type: 'string' },
          },
        },
      },
      wrangler_changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            scope: { type: 'string' },
            env: { type: ['string', 'null'] },
            binding: { type: 'string' },
            kind: { type: 'string' },
            from: { type: 'string' },
            to: { type: 'string' },
            applied: { type: 'boolean' },
          },
        },
      },
      template_drift: {
        type: 'object',
        properties: {
          deprecated_dashboard_service_bindings: { type: 'array' },
          has_wrangler_drift: { type: 'boolean' },
          has_migration_drift: { type: 'boolean' },
        },
      },
      report: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Upgrading a site project to the recommended @aisaaskit SDK version or reporting SDK compliance heartbeat'],
  avoidWhen: [],
  examples: [
    'aisaaskit project upgrade --dir ./my-app --dry-run --json',
    'aisaaskit project upgrade --dir ./my-app --apply --json',
    'aisaaskit project upgrade --project my-app --report --env production --json',
  ],
}

export const APP_VERIFY_SPEC: CommandSpec = {
  id: 'project.verify',
  path: ['project', 'verify'],
  summary:
    'Run static manifest, tracking-to-funnel consistency, env isolation, AppGraph, SEO/GEO, and SDK wiring guards',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Check running project, env and provider configuration (read-only)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      strict: {
        type: 'boolean',
        description:
          'Treat SDK wiring hand-written duplicate warnings and P1 security gaps in ejected modules (sdk.managed_modules) as blocking failures',
      },
      security: {
        type: 'boolean',
        description:
          'Enforce strict security patch baseline check in sdk.local_version_drift with one-command upgrade hint',
      },
      'allow-indexnow-key-rotation': {
        type: 'boolean',
        description:
          'Explicitly allow deleting or rotating a pinned IndexNow key file (public/<32hex>.txt) during seo.indexnow_key_pinned check',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      passed: { type: 'boolean' },
      sdk_wiring: { type: 'object' },
      managed_modules: { type: 'object' },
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
  useWhen: ['Running full pre-release local verification gate (exits 7 on failure)'],
  avoidWhen: [],
  examples: ['aisaaskit project verify --dir ./my-app --json', 'aisaaskit project verify --project my-app --json'],
}

export const APP_GRAPH_EXPORT_SPEC: CommandSpec = {
  id: 'project.graph.export',
  path: ['project', 'graph', 'export'],
  summary: 'Compile deterministic local aisaas.app.graph/v1 snapshot from project sources',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      out: { type: 'string', description: 'Output JSON path (defaults to .aisaas/graph.json)' },
      'no-write': { type: 'boolean', description: 'Return graph without writing .aisaas/graph.json' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      output_path: { type: 'string' },
      dry_run: { type: 'boolean' },
      modified_files: { type: 'array', items: { type: 'string' } },
      graph: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Exporting deterministic AppGraph for impact analysis, CI gates, or AISaaS Console projection'],
  avoidWhen: [],
  examples: ['aisaaskit project graph export --dir ./my-app --json'],
}

export const APP_GRAPH_QUERY_SPEC: CommandSpec = {
  id: 'project.graph.query',
  path: ['project', 'graph', 'query'],
  summary: 'Query a node in AppGraph to inspect incoming/outgoing relations and 1-hop impact set (detects stale .aisaas/graph.json)',
  inputSchema: {
    type: 'object',
    properties: {
      'node-id': { type: 'string', description: 'Target node ID (positional)' },
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      graph: { type: 'string', description: 'Optional explicit path to graph.json' },
      fresh: { type: 'boolean', description: 'Recompile AppGraph fresh from source instead of reading .aisaas/graph.json' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      node: { type: 'object' },
      incoming: { type: 'array' },
      outgoing: { type: 'array' },
      affected_node_ids: { type: 'array' },
      stale: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Finding what funnels, pages, or actions depend on a given table, action, or tracking_event'],
  avoidWhen: [],
  examples: ['aisaaskit project graph query tracking_event:tool_generated --dir ./my-app --fresh --json'],
}

export const APP_GRAPH_PUSH_SPEC: CommandSpec = {
  id: 'project.graph.push',
  path: ['project', 'graph', 'push'],
  summary:
    'Compile fresh AppGraph and upload it to AISaaS Console (records snapshot in .aisaas/state/graph-last-push.json without mutating tracked .aisaas/graph.json)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'], description: 'Target AISaaS Console environment (default: production)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      url: { type: 'string', description: 'Optional explicit AISaaS Console base URL' },
      token: { type: 'string', description: 'Optional Bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string' },
      env: { type: 'string' },
      graph_id: { type: 'string' },
      graph_digest: { type: 'string' },
      node_count: { type: 'number' },
      edge_count: { type: 'number' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Syncing the latest compiled AppGraph to AISaaS Console for heatmaps, impact analysis, and remote diff baselines'],
  avoidWhen: [],
  examples: [
    'aisaaskit project graph push --project my-app --env sandbox --json',
    'aisaaskit project graph push --project my-app --env production --dir ~/repos/example-app --json',
  ],
}

export const APP_ADD_SPEC: CommandSpec = {
  id: 'project.add',
  path: ['project', 'add'],
  summary:
    'Add a named capability (auth|billing|credits|email|analytics|seo|ai|agent|game|ml|mcp-server|extension|extractor) to an AISaaS project',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      capability: {
        type: 'string',
        enum: [
          'auth',
          'billing',
          'credits',
          'email',
          'analytics',
          'seo',
          'ai',
          'agent',
          'game',
          'ml',
          'mcp-server',
          'extension',
          'extractor',
          'extractors',
          'media',
        ],
        description:
          'Capability name to enable (also accepted as positional argument; extractor aliases: extractors, media)',
      },
      'with-sandbox': {
        type: 'boolean',
        description:
          'When adding the agent capability, also wire @aisaaskit/agent/sandbox container execution tools (Mode B; requireExecApproval: true)',
      },
      'sandbox-provider': {
        type: 'string',
        enum: ['auto', 'e2b', 'cloudflare', 'http'],
        description:
          'Sandbox runtime provider template when --with-sandbox is set (auto = default DO + HTTP fallback; e2b = E2B Firecracker microVM; cloudflare = @cloudflare/sandbox native; http = self-hosted @aisaaskit/sandbox-runner)',
      },
      'update-ui': {
        type: 'boolean',
        description:
          'When updating the agent capability, refresh ONLY web/src/components/AgentChat.tsx and web/src/pages/CopilotPage.tsx without modifying server/agent.ts or config files',
      },
      modules: {
        type: 'string',
        description:
          'Comma-separated extractor modules when adding extractor capability (video,transcript,comments,web,analyze)',
      },
      'with-user-keys': {
        type: 'boolean',
        description:
          'When adding mcp-server, also scaffold D1 user_api_keys migration and per-account ctx.auth.actorKey credit metering lookup',
      },
      model: {
        type: 'string',
        enum: ['plan-a-credits', 'classic'],
        description:
          'Billing model when adding billing capability (plan-a-credits also scaffolds @aisaaskit/kit/credits 3-table D1 ledger, hooks, and /api/credits guidance)',
      },
      force: {
        type: 'boolean',
        description: 'Overwrite existing scaffolded files when re-running project add',
      },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string' },
      mode: { type: 'string', enum: ['edge', 'sandbox'] },
      with_sandbox: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      already_enabled: { type: 'boolean' },
      capabilities: { type: 'array' },
      modified_files: { type: 'array' },
      added_dependency: { type: 'object' },
      files_written: { type: 'array' },
      routes_scaffolded: { type: 'array' },
      env_vars_required: { type: 'array' },
      required_env_vars: { type: 'array', items: { type: 'string' } },
      already_scaffolded_files: { type: 'array', items: { type: 'string' } },
      next_steps: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Enabling a standard AISaaS capability module or scaffolding @aisaaskit/extractors routes in a project'],
  avoidWhen: [],
  examples: [
    'aisaaskit project add billing --dir ./my-app --json',
    'aisaaskit project add credits --dir ./my-app --json',
    'aisaaskit project add email --dir ./my-app --json',
    'aisaaskit project add agent --dir ./my-app --json',
    'aisaaskit project add agent --with-sandbox --dir ./my-app --json',
    'aisaaskit project add mcp-server --dir ./my-app --json',
    'aisaaskit project add extension --dir ./my-app --json',
    'aisaaskit project add extractor --modules video,comments,web --dir ./my-app --json',
    'aisaaskit project add --capability ai --dry-run --json',
  ],
}

export const APP_DEV_SPEC: CommandSpec = {
  id: 'project.dev',
  path: ['project', 'dev'],
  summary: 'Inspect package.json dev script & ports; return structured launch plan in --dry-run/--non-interactive or spawn dev server',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      port: { type: 'string', description: 'Optional dev server port override' },
      host: { type: 'string', description: 'Bind host (defaults to 127.0.0.1)' },
      wrangler: {
        type: 'boolean',
        description:
          'Directly launch local Cloudflare Workers dev via npx wrangler dev --local when a wrangler config exists',
      },
      'non-interactive': {
        type: 'boolean',
        description: 'Return structured launch plan without spawning an interactive dev server',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      package_manager: { type: 'string' },
      script_command: { type: 'string' },
      port: { type: 'number' },
      url: { type: 'string' },
      spawned: { type: 'boolean' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'interactive',
  useWhen: ['Starting local development server or inspecting its launch command and port'],
  avoidWhen: [],
  examples: [
    'aisaaskit project dev --dir ./my-app --dry-run --json',
    'aisaaskit project dev --dir ./my-app --non-interactive --json',
  ],
}

export const APP_BUILD_SPEC: CommandSpec = {
  id: 'project.build',
  path: ['project', 'build'],
  summary: 'Run project build (pnpm/npm run build) and return build status plus dist artifact digest summary',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      built: { type: 'boolean' },
      dry_run: { type: 'boolean' },
      dist: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Building production bundle and computing dist artifact digest before project deploy plan'],
  avoidWhen: [],
  examples: ['aisaaskit project build --dir ./my-app --json', 'aisaaskit project build --dir ./my-app --dry-run --json'],
}

export const APP_GRAPH_DIFF_SPEC: CommandSpec = {
  id: 'project.graph.diff',
  path: ['project', 'graph', 'diff'],
  summary:
    'Diff two AppGraph snapshots (2-arg), a baseline against the current workspace (1-arg), or the auto-located latest baseline against current workspace (0-arg), exiting 7 on breaking changes',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory for compiling current workspace AppGraph and locating baseline snapshots (defaults to cwd)' },
      base: { type: 'string', description: 'Base graph.json path or project dir (positional 1; alias --from)' },
      head: { type: 'string', description: 'Head graph.json path or project dir (positional 2; alias --to; defaults to compiled current workspace when omitted)' },
      from: { type: 'string', description: 'Base graph.json path or project dir (alias for --base)' },
      to: { type: 'string', description: 'Head graph.json path or project dir (alias for --head)' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      base_digest: { type: 'string' },
      head_digest: { type: 'string' },
      affected_node_ids: { type: 'array' },
      findings: { type: 'array' },
      has_breaking: { type: 'boolean' },
      diff_mode: { type: 'string', enum: ['explicit', 'baseline_vs_current', 'auto_baseline_vs_current'] },
      baseline_source: { type: 'string' },
      head_source: { type: 'string' },
    },
  },
  effects: { local: 'read', remote: 'none' },
  auth: 'optional',
  risk: 'low',
  permissions: [],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Computing targeted walkthrough scope and gating breaking tracking/table/entitlement removals'],
  avoidWhen: [],
  examples: [
    'aisaaskit project graph diff --json',
    'aisaaskit project graph diff .aisaas/app-graph.json --json',
    'aisaaskit project graph diff base-graph.json head-graph.json --json',
  ],
}

export const APP_LIST_SPEC: CommandSpec = {
  id: 'project.list',
  path: ['project', 'list'],
  summary: 'List AISaaS apps combining Control Plane metadata (domain, type, freeze state) with linked local repo paths, SDK versions, and Git status',
  inputSchema: {
    type: 'object',
    properties: {
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      local: { type: 'boolean', description: 'List locally linked/scanned apps offline without querying the Control Plane' },
      scan: { type: 'string', description: 'Scan a root directory for candidate local AISaaS repositories' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane API bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string' },
      env: { type: 'string' },
      apps_file: { type: 'string' },
      count: { type: 'number' },
      linked_local_count: { type: 'number' },
      apps: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.read', 'dashboard.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Inspecting all registered AISaaS apps alongside local repo paths, SDK versions, Git cleanliness, and freeze windows'],
  avoidWhen: [],
  examples: [
    'aisaaskit project list --env production --json',
    'aisaaskit project list --local --json',
    'aisaaskit project list --local --scan ~/repos --json',
  ],
}

export const APP_LINK_SPEC: CommandSpec = {
  id: 'project.link',
  path: ['project', 'link'],
  summary: 'Link local repository directories to AISaaS Console project IDs in ~/.config/aisaas/apps.json (single repo or batch --scan)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project ID to link (or unlink); inferred automatically when omitted' },
      dir: { type: 'string', description: 'Local repository directory to bind (defaults to cwd)' },
      scan: { type: 'string', description: 'Root directory to batch-scan and reconcile with AISaaS Console projects (e.g. ~/repos)' },
      unlink: { type: 'boolean', description: 'Remove the local path mapping for --project <id>' },
      env: {
        type: 'string',
        enum: ['local', 'sandbox', 'production'],
        description: 'Control Plane environment to reconcile remote apps against during --scan (default: production)',
      },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane API bearer token' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      apps_file: { type: 'string' },
      app_id: { type: 'string' },
      local_dir: { type: ['string', 'null'] },
      linked_count: { type: 'number' },
      apps: { type: 'array' },
    },
  },
  effects: { local: 'write', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['workspace.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Binding local git repositories to project IDs so `--project <id>` works from any directory without `cd`'],
  avoidWhen: [],
  examples: [
    'aisaaskit project link --scan ~/repos --json',
    'aisaaskit project link --project my-app --dir ~/repos/example-app --json',
    'aisaaskit project link --project my-app --unlink --json',
  ],
}

export const APP_REGISTER_SPEC: CommandSpec = {
  id: 'project.register',
  path: ['project', 'register'],
  summary: 'Register or update an AISaaS project in AISaaS Console and link its local repository in ~/.config/aisaas/apps.json',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project ID (also accepted as positional <project>)' },
      name: { type: 'string', description: 'Human-readable project name' },
      domain: { type: 'string', description: 'Primary production domain (e.g. example.com)' },
      'repo-url': { type: 'string', description: 'Git repository URL' },
      'site-type': {
        type: 'string',
        enum: ['tool', 'ai_tool', 'game_portal', 'saas', 'content'],
        description: 'Site archetype (tool | ai_tool | game_portal | saas | content)',
      },
      'autonomy-level': {
        type: 'string',
        enum: ['A0', 'A1', 'A2', 'A3', 'A4'],
        description: 'Autonomy governance level (A0..A4)',
      },
      'primary-funnel-id': { type: 'string', description: 'Primary conversion funnel ID' },
      'reports-index-url': { type: 'string', description: 'Public HTTPS URL of the site /reports/index.json syndication feed' },
      dir: { type: 'string', description: 'Local project directory to inspect and link in workspace' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target Control Plane environment (sandbox | production)',
      },
      file: { type: 'string', description: 'Optional JSON or YAML manifest file with registration defaults' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane API bearer token' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      registered: { type: 'boolean' },
      app_id: { type: 'string' },
      project_id: { type: 'string' },
      env: { type: 'string' },
      site_type: { type: 'string' },
      requested_site_type: { type: 'string' },
      canonical_site_type: { type: 'string' },
      journey: { type: 'array', items: { type: 'string' } },
      first_value: { type: ['string', 'null'] },
      paid_outcome: { type: ['string', 'null'] },
      local_dir: { type: ['string', 'null'] },
      project: { type: 'object' },
    },
  },
  effects: { local: 'write', remote: 'write' },
  auth: 'required',
  risk: 'low',
  permissions: ['workspace.write', 'dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Registering a new or adopted AISaaS site in AISaaS Console and linking its local directory in workspace'],
  avoidWhen: [],
  examples: [
    'aisaaskit project register my-tool --domain my-tool.com --site-type tool --env production --json',
    'aisaaskit project register --project my-tool --dir ./my-tool --env sandbox --dry-run --json',
  ],
}

export const APP_FREEZE_SPEC: CommandSpec = {
  id: 'project.freeze',
  path: ['project', 'freeze'],
  summary: 'Freeze or unfreeze automated mutations on an AISaaS project in AISaaS Console during an observation window',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project ID to freeze or unfreeze (also accepted as positional <project>)' },
      env: {
        type: 'string',
        enum: ['sandbox', 'production'],
        description: 'Target Control Plane environment (sandbox | production)',
      },
      until: { type: 'string', description: 'Freeze expiration ISO-8601 date or timestamp (required unless --clear)' },
      reason: { type: 'string', description: 'Audit reason for freezing or unfreezing' },
      clear: { type: 'boolean', description: 'Clear active freeze (unfreeze the app)' },
      url: { type: 'string', description: 'Override Control Plane base URL' },
      token: { type: 'string', description: 'Override Control Plane API bearer token' },
    },
    required: ['env'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      app_id: { type: 'string' },
      project_id: { type: 'string' },
      is_frozen: { type: 'boolean' },
      freeze_until: { type: ['string', 'null'] },
      governance: { type: 'object' },
    },
  },
  effects: { local: 'none', remote: 'write' },
  auth: 'required',
  risk: 'medium',
  permissions: ['dashboard.write'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: true, async: false, resume: false },
  outputMode: 'json',
  useWhen: ['Freezing autonomous site mutations during a growth experiment observation window or clearing an active freeze'],
  avoidWhen: [],
  examples: [
    'aisaaskit project freeze my-app --until 2026-12-31T00:00:00Z --reason "Experiment observation window" --env production --json',
    'aisaaskit project freeze --project my-app --clear --env production --json',
  ],
}

export const APP_LOGS_SPEC: CommandSpec = {
  id: 'project.logs',
  path: ['project', 'logs'],
  summary:
    'Read Control Plane CLI LoopLogs or local JSONL logs (not Cloudflare Worker live runtime tail; use `wrangler tail` for Worker stdout/exceptions), or aggregate error groups and open findings (--errors)',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Target project ID (resolved via ~/.config/aisaas/apps.json or cwd)' },
      dir: { type: 'string', description: 'Project directory (defaults to cwd)' },
      file: { type: 'string', description: 'Optional path to local JSONL log file' },
      local: {
        type: 'boolean',
        description: 'Read local JSONL logs offline without authenticating or querying AISaaS Console',
      },
      env: { type: 'string', enum: ['local', 'sandbox', 'production'] },
      level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
      errors: {
        type: 'boolean',
        description: 'Aggregate recurring error groups via /v1/projects/:app/environments/:env/errors or local logs.jsonl',
      },
      failures: {
        type: 'boolean',
        description:
          'Normalize remote LoopLogs and local logs.jsonl entries, filter failing runs, and include a unified failure_summary (by_code + slowest_commands)',
      },
      days: { type: 'string', description: 'Lookback window in days when --errors is set (default: 7)' },
      limit: { type: 'string', description: 'Max number of log entries to return (default: 100)' },
      url: { type: 'string', description: 'Optional Control Plane base URL override' },
      token: { type: 'string', description: 'Optional Control Plane API bearer token override' },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: ['remote_dashboard', 'local_state'] },
      log_source: { type: 'string' },
      worker_runtime_logs_hint: { type: 'string' },
      count: { type: 'number' },
      entries: { type: 'array' },
      failure_summary: { type: 'object' },
      total_errors: { type: 'number' },
      runtime_error_groups_count: { type: 'number' },
      open_findings_count: { type: 'number' },
      total_issues: { type: 'number' },
      groups: { type: 'array' },
    },
  },
  effects: { local: 'read', remote: 'read' },
  auth: 'optional',
  risk: 'low',
  permissions: ['logs.read'],
  confirmation: 'none',
  mayIncurCost: false,
  supports: { dryRun: false, async: false, resume: false },
  outputMode: 'jsonl',
  useWhen: [
    'Inspecting local or remote AISaaS Console structured runtime and loop logs',
    'Aggregating recurring runtime error groups with --errors',
  ],
  avoidWhen: [],
  examples: [
    'aisaaskit project logs --level error --json',
    'aisaaskit project logs --project my-app --env sandbox --limit 50 --json',
    'aisaaskit project logs --project my-app --errors --days 7 --env production --json',
    'aisaaskit project logs --format jsonl',
  ],
}
