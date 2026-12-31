import {
  formatBytesHuman,
  formatStatusCell,
  isPlainObject,
  renderTable,
  type Palette,
} from './format-primitives.js'

export function renderProjectRuntime(
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  if (data.dry_run === true) {
    const configs = Array.isArray(data.wrangler_configs)
      ? data.wrangler_configs.map(String).join(', ')
      : '-'
    return [
      `${p.bold('AISaaS Project Runtime')}  ${p.yellow('[DRY-RUN]')}`,
      `  Env:      ${p.cyan(String(data.env ?? '-'))}  ${p.dim(`(since=${String(data.since ?? '-')})`)}`,
      `  Configs:  ${configs || '-'}`,
      `  D1 DB:    ${String(data.d1_database ?? '-')}`,
      `  Mode:     ${data.tail ? 'wrangler tail' : 'runtime snapshot'}`,
    ]
  }

  if (data.mode === 'tail') {
    const captured = Array.isArray(data.lines) ? data.lines.map(String) : []
    const lines: string[] = [
      `${p.bold('AISaaS Project Runtime Tail')}  ${p.cyan(String(data.env ?? '-'))}  ${p.dim(`(${String(data.captured_lines ?? captured.length)} lines, ${String(data.duration_seconds ?? '-')}s)`)}`,
    ]
    if (captured.length === 0) {
      lines.push(p.dim('  (no log lines captured in window)'))
    } else {
      lines.push('')
      for (const l of captured.slice(-25)) {
        lines.push(`  ${l}`)
      }
    }
    return lines
  }

  if (!Array.isArray(data.workers) && !data.health_status) {
    return null
  }

  const health = String(data.health_status ?? verdict)
  const lines: string[] = [
    `${p.bold('AISaaS Project Runtime')}  ${formatStatusCell(health.toUpperCase(), p)}  ${p.dim(`(env=${String(data.env ?? '-')}  since=${String(data.since ?? '-')})`)}`,
  ]

  const workers = Array.isArray(data.workers) ? data.workers.filter(isPlainObject) : []
  if (workers.length > 0) {
    lines.push('', p.bold('Workers'))
    lines.push(
      ...renderTable(
        ['CONFIG', 'WORKER', 'ACTIVE VERSION', 'DEPLOYED AT'],
        workers.map((w) => [
          p.cyan(String(w.wrangler_config ?? '-')),
          String(w.worker_name ?? '-'),
          String(w.active_version_id ?? '-'),
          String(w.deployed_at ?? '-'),
        ]),
        p,
        { maxColWidth: 38, indent: '  ' },
      ),
    )
  }

  if (isPlainObject(data.events_summary)) {
    const ev = data.events_summary
    lines.push(
      '',
      `${p.bold('D1 Events')}  ${p.dim(`(db=${String(ev.database ?? '-')}  table=${String(ev.table ?? '-')}  total=${String(ev.total_events ?? 0)})`)}`,
    )
    const breakdown = Array.isArray(ev.breakdown) ? ev.breakdown.filter(isPlainObject) : []
    if (breakdown.length > 0) {
      const hasQa = Boolean(ev.qa_split_supported)
      lines.push(
        ...renderTable(
          hasQa ? ['EVENT', 'QA', 'COUNT'] : ['EVENT', 'COUNT'],
          breakdown.slice(0, 15).map((r) =>
            hasQa
              ? [p.cyan(String(r.event ?? '-')), r.is_qa ? p.yellow('qa') : p.green('real'), String(r.cnt ?? 0)]
              : [p.cyan(String(r.event ?? '-')), String(r.cnt ?? 0)],
          ),
          p,
          { maxColWidth: 40, indent: '  ' },
        ),
      )
    }
  }

  if (isPlainObject(data.credits_ledger)) {
    const cl = data.credits_ledger
    const resCount = Number(cl.active_reservations ?? 0)
    lines.push(
      '',
      `${p.bold('Credits Ledger')}  grants=${String(cl.grants ?? 0)}  remaining=${String(cl.total_remaining ?? 0)}  active_reservations=${resCount > 0 ? p.yellow(String(resCount)) : p.green('0')}  ledger=${String(cl.ledger_entries ?? 0)}`,
    )
  }

  if (isPlainObject(data.webhooks)) {
    lines.push(
      `${p.bold('Webhooks')}  table=${String(data.webhooks.table ?? '-')}  total=${String(data.webhooks.total_recorded ?? 0)}`,
    )
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings.map(String) : []
  if (warnings.length > 0) {
    lines.push('', p.bold('Warnings'))
    for (const w of warnings) {
      lines.push(`  ${p.yellow('!')} ${w}`)
    }
  }

  const alerts = Array.isArray(data.alerts) ? data.alerts.filter(isPlainObject) : []
  if (alerts.length > 0) {
    lines.push('', p.bold(`Alerts (${alerts.length})`))
    const keys = Object.keys(alerts[0]!).slice(0, 5)
    lines.push(
      ...renderTable(
        keys.map((k) => k.toUpperCase()),
        alerts.slice(0, 10).map((a) => keys.map((k) => String(a[k] ?? '-'))),
        p,
        { maxColWidth: 32, indent: '  ' },
      ),
    )
  }

  return lines
}

export function renderGameCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  const dryBadge = data.dryRun === true || data.dry_run === true ? `  ${p.yellow('[DRY-RUN]')}` : ''

  if (commandId === 'game.add' && typeof data.slug === 'string') {
    const files = Array.isArray(data.filesCreated) ? data.filesCreated.map(String) : []
    const lines = [
      `${p.bold('AISaaS Game Scaffold')}  ${formatStatusCell(verdict, p)}${dryBadge}`,
      `  Slug:      ${p.cyan(data.slug)}  (${String(data.engine ?? 'html5')})`,
      `  Registry:  ${data.registryUpdated ? p.green('updated') : p.dim('unchanged')}`,
      `  Files:     ${files.length} created`,
    ]
    if (files.length > 0) {
      lines.push('')
      for (const f of files.slice(0, 12)) lines.push(`  + ${f}`)
      if (files.length > 12) lines.push(p.dim(`  ... +${files.length - 12} more`))
    }
    return lines
  }

  if (commandId === 'game.build') {
    if (Array.isArray(data.builds)) {
      const builds = data.builds.filter(isPlainObject)
      return [
        `${p.bold('AISaaS Game Build')}  ${formatStatusCell(verdict, p)}${dryBadge}  ${p.dim(`(target=${String(data.target ?? '-')}  ${String(data.passed ?? 0)}/${String(data.total ?? builds.length)} passed)`)}`,
        '',
        ...renderTable(
          ['SLUG', 'ENGINE', 'TARGET', 'SIZE', 'STATUS'],
          builds.map((b) => [
            p.cyan(String(b.slug ?? '-')),
            String(b.engine ?? '-'),
            String(b.target ?? '-'),
            formatBytesHuman(b.bytes),
            formatStatusCell(Boolean(b.ok), p),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      ]
    }
    if (typeof data.slug === 'string') {
      const budget = isPlainObject(data.budget) ? data.budget : null
      return [
        `${p.bold('AISaaS Game Build')}  ${formatStatusCell(Boolean(data.ok), p)}${dryBadge}`,
        `  Slug:    ${p.cyan(data.slug)}  (${String(data.engine ?? '-')} -> ${String(data.target ?? '-')})`,
        `  Size:    ${formatBytesHuman(data.bytes)}${budget ? `  (budget: ${formatStatusCell(Boolean(budget.pass), p)})` : ''}`,
        `  Output:  ${String(data.outDir ?? '-')}`,
      ]
    }
  }

  if (commandId === 'game.pack') {
    if (Array.isArray(data.packs)) {
      const packs = data.packs.filter(isPlainObject)
      return [
        `${p.bold('AISaaS Game Pack')}  ${formatStatusCell(verdict, p)}${dryBadge}  ${p.dim(`(channel=${String(data.channel ?? '-')}  ${String(data.passed ?? 0)}/${String(data.total ?? packs.length)} passed)`)}`,
        '',
        ...renderTable(
          ['SLUG', 'CHANNEL', 'FILES', 'SIZE', 'STATUS'],
          packs.map((pk) => [
            p.cyan(String(pk.slug ?? '-')),
            String(pk.channel ?? data.channel ?? '-'),
            String(pk.file_count ?? '-'),
            formatBytesHuman(pk.bytes ?? pk.totalBytes),
            formatStatusCell(Boolean(pk.ok), p),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      ]
    }
    if (typeof data.slug === 'string') {
      const violations = Array.isArray(data.violations) ? data.violations : []
      const lines = [
        `${p.bold('AISaaS Game Pack')}  ${formatStatusCell(Boolean(data.ok), p)}${dryBadge}`,
        `  Slug:     ${p.cyan(data.slug)}  (channel: ${p.cyan(String(data.channel ?? '-'))})`,
        `  Files:    ${String(data.file_count ?? 0)}  |  Raw: ${formatBytesHuman(data.bytes ?? data.totalBytes)}${data.zip_bytes ? `  |  Zip: ${formatBytesHuman(data.zip_bytes)}` : ''}`,
      ]
      if (data.zip_path || data.writtenToDir) {
        lines.push(`  Artifact: ${String(data.zip_path ?? data.writtenToDir)}`)
      }
      if (violations.length > 0) {
        lines.push('', p.bold(`Violations (${violations.length})`))
        lines.push(
          ...renderTable(
            ['RULE / DETAIL'],
            violations.slice(0, 15).map((v) => [
              isPlainObject(v) ? `${String(v.code ?? v.rule ?? 'violation')}: ${String(v.message ?? v.reason ?? JSON.stringify(v))}` : String(v),
            ]),
            p,
            { indent: '  ' },
          ),
        )
      }
      return lines
    }
  }

  if (commandId === 'game.walkthrough' && typeof data.slug === 'string') {
    const assertions = Array.isArray(data.assertions) ? data.assertions.filter(isPlainObject) : []
    const lines = [
      `${p.bold('AISaaS Game Walkthrough')}  ${formatStatusCell(verdict, p)}  ${p.dim(`(slug=${data.slug}  passed=${String(data.passed ?? 0)}  failed=${String(data.failed ?? 0)})`)}`,
    ]
    if (assertions.length > 0) {
      lines.push('')
      lines.push(
        ...renderTable(
          ['ASSERTION', 'STATUS', 'DETAIL'],
          assertions.map((a) => [
            p.cyan(String(a.id ?? a.name ?? '-')),
            formatStatusCell(Boolean(a.passed ?? a.pass ?? a.ok), p),
            String(a.message ?? a.detail ?? a.reason ?? '-'),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      )
    }
    return lines
  }

  if (commandId === 'game.playtest' && typeof data.slug === 'string') {
    const assertions = Array.isArray(data.assertions) ? data.assertions.filter(isPlainObject) : []
    const fpsPart = typeof data.measuredFps === 'number' ? `  fps=${data.measuredFps}` : ''
    const deltaPart =
      typeof data.canvasPixelDeltaPct === 'number' ? `  delta=${data.canvasPixelDeltaPct}%` : ''
    const lines = [
      `${p.bold('AISaaS Game Playtest')}  ${formatStatusCell(verdict, p)}  ${p.dim(`(slug=${data.slug}  passed=${String(data.passed ?? 0)}  failed=${String(data.failed ?? 0)}${fpsPart}${deltaPart})`)}`,
    ]
    if (assertions.length > 0) {
      lines.push('')
      lines.push(
        ...renderTable(
          ['ASSERTION', 'STATUS', 'DETAIL'],
          assertions.map((a) => [
            p.cyan(String(a.id ?? a.name ?? '-')),
            formatStatusCell(Boolean(a.passed ?? a.pass ?? a.ok), p),
            String(a.message ?? a.detail ?? a.reason ?? '-'),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      )
    }
    return lines
  }

  if (commandId === 'game.ads.audit' && Array.isArray(data.findings)) {
    const findings = data.findings.filter(isPlainObject)
    return [
      `${p.bold('AISaaS Game Ads Audit')}  ${formatStatusCell(verdict, p)}  ${p.dim(`(${findings.length} finding(s))`)}`,
      '',
      ...renderTable(
        ['SEVERITY', 'RULE', 'MESSAGE'],
        findings.map((f) => [
          formatStatusCell(String(f.severity ?? 'info'), p),
          p.cyan(String(f.rule ?? f.code ?? f.id ?? '-')),
          String(f.message ?? f.detail ?? '-'),
        ]),
        p,
        { maxColWidth: 34 },
      ),
    ]
  }

  if (commandId === 'game.policy.check') {
    if (Array.isArray(data.checks)) {
      const checks = data.checks.filter(isPlainObject)
      return [
        `${p.bold('AISaaS Game Policy Check')}  ${formatStatusCell(verdict, p)}  ${p.dim(`(channel=${String(data.channel ?? '-')}  ${String(data.passed ?? 0)}/${String(data.total ?? checks.length)} passed)`)}`,
        '',
        ...renderTable(
          ['SLUG', 'CHANNEL', 'FAILED', 'A4 BLOCKERS', 'STATUS'],
          checks.map((c) => [
            p.cyan(String(c.slug ?? '-')),
            String(c.channel ?? data.channel ?? '-'),
            String(Array.isArray(c.failedRules) ? c.failedRules.length : 0),
            String(Array.isArray(c.a4Blockers) ? c.a4Blockers.length : 0),
            formatStatusCell(Boolean(c.ok), p),
          ]),
          p,
          { maxColWidth: 32 },
        ),
      ]
    }
    if (typeof data.channel === 'string' || typeof data.slug === 'string') {
      const failedRules = Array.isArray(data.failedRules) ? data.failedRules.filter(isPlainObject) : []
      const a4Blockers = Array.isArray(data.a4Blockers) ? data.a4Blockers.map(String) : []
      const lines = [
        `${p.bold('AISaaS Game Policy Check')}  ${formatStatusCell(Boolean(data.ok), p)}`,
        `  Slug:     ${p.cyan(String(data.slug ?? '-'))}  |  Channel: ${p.cyan(String(data.channel ?? '-'))}  ${data.policyVersion ? p.dim(`(v${String(data.policyVersion)})`) : ''}`,
        `  Summary:  failed=${failedRules.length}  a4_blockers=${a4Blockers.length}`,
      ]
      if (failedRules.length > 0) {
        lines.push('')
        lines.push(
          ...renderTable(
            ['RULE', 'SEVERITY', 'DETAIL'],
            failedRules.map((r) => [
              p.cyan(String(r.id ?? r.ruleId ?? '-')),
              formatStatusCell(String(r.severity ?? 'error'), p),
              String(r.reason ?? r.title ?? r.description ?? '-'),
            ]),
            p,
            { maxColWidth: 34 },
          ),
        )
      }
      if (a4Blockers.length > 0) {
        lines.push('', `  ${p.yellow('A4 Human Gate:')} ${a4Blockers.join(', ')}`)
      }
      return lines
    }
  }

  if (commandId === 'game.policy.sync' && isPlainObject(data.pack)) {
    const pack = data.pack
    const rules = Array.isArray(pack.rules) ? pack.rules.length : 0
    return [
      `${p.bold('AISaaS Game Policy Sync')}  ${formatStatusCell(verdict, p)}`,
      `  Channel:  ${p.cyan(String(data.channel ?? pack.channel ?? '-'))} (${String(pack.display_name ?? '-')})`,
      `  Version:  ${String(pack.version ?? '-')}  |  Rules: ${rules}`,
      `  Source:   ${String(pack.source_url ?? '-')}`,
    ]
  }

  if (commandId === 'game.publish' && typeof data.slug === 'string') {
    const blockers = Array.isArray(data.a4Blockers) ? data.a4Blockers.map(String) : []
    const lines = [
      `${p.bold('AISaaS Game Publish')}  ${formatStatusCell(String(data.status ?? verdict), p)}${dryBadge}`,
      `  Slug:     ${p.cyan(data.slug)}  |  Channel: ${p.cyan(String(data.channel ?? '-'))}  |  Mode: ${String(data.mode ?? '-')}`,
    ]
    if (blockers.length > 0) {
      lines.push(`  ${p.yellow('A4 Blockers:')} ${blockers.join(', ')}`)
    }
    return lines
  }

  return null
}

export function renderMlCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  const dryBadge = data.dryRun === true || data.dry_run === true ? `  ${p.yellow('[DRY-RUN]')}` : ''

  if (commandId === 'ml.provider.status' && data.providers) {
    const formatProviderRow = (name: string, raw: Record<string, unknown>): string[] => {
      const configured = Boolean(raw.configured)
      const probe = isPlainObject(raw.probe) ? raw.probe : null
      const missing = Array.isArray(raw.missing) ? raw.missing.map(String).filter(Boolean) : []
      const endpoints = isPlainObject(raw.endpoints) ? raw.endpoints : null
      const capabilities = Array.isArray(raw.capabilities)
        ? raw.capabilities.map(String).filter(Boolean)
        : []

      let statusLabel: string
      if (probe?.attempted) {
        if (probe.stub_gateway === true) {
          statusLabel = p.yellow('stub_gateway')
        } else if (probe.reachable && probe.inference_ready === false) {
          statusLabel = p.yellow('train-only')
        } else if (probe.reachable) {
          statusLabel = p.green(`HTTP ${String(probe.status ?? 200)}`)
        } else {
          statusLabel = p.red('unreachable')
        }
      } else {
        statusLabel = formatStatusCell(String(raw.status ?? (configured ? 'ready' : 'unconfigured')), p)
      }

      const detailParts: string[] = []
      if (!configured && missing.length > 0) {
        detailParts.push(`missing: ${missing.join(', ')}`)
      } else {
        if (probe?.attempted) {
          if (probe.stub_gateway === true) {
            detailParts.push('no live weights mounted')
          } else if (probe.reachable) {
            if (typeof probe.gpu_tier === 'string' && probe.gpu_tier) {
              detailParts.push(`gpu=${probe.gpu_tier}`)
            }
            if (probe.live_weights_mounted === true) {
              detailParts.push('live weights')
            }
            if (typeof probe.latencyMs === 'number') {
              detailParts.push(`${probe.latencyMs}ms`)
            }
          } else if (!probe.reachable && probe.reason) {
            detailParts.push(String(probe.reason))
          }
        }
        if (endpoints) {
          const entries = Object.entries(endpoints)
          const enabled = entries.filter(([, v]) => Boolean(v)).map(([k]) => k)
          detailParts.push(`endpoints ${enabled.length}/${entries.length} (${enabled.join(',') || 'none'})`)
        } else if (raw.inferenceUrl || raw.baseUrl || raw.endpoint || raw.detail || raw.reason) {
          detailParts.push(
            String(raw.inferenceUrl ?? raw.baseUrl ?? raw.endpoint ?? raw.detail ?? raw.reason),
          )
        } else if (capabilities.length > 0) {
          detailParts.push(capabilities.slice(0, 3).join(', '))
        }
      }

      return [
        p.cyan(name),
        configured ? p.green('configured') : p.yellow('unconfigured'),
        statusLabel,
        detailParts.join(' · ') || '-',
      ]
    }

    const rows: string[][] = []
    if (Array.isArray(data.providers)) {
      for (const item of data.providers.filter(isPlainObject)) {
        rows.push(formatProviderRow(String(item.provider ?? item.name ?? '-'), item))
      }
    } else if (isPlainObject(data.providers)) {
      for (const [name, raw] of Object.entries(data.providers)) {
        if (!isPlainObject(raw)) continue
        rows.push(formatProviderRow(name, raw))
      }
    }
    if (rows.length > 0) {
      const probeTag = data.probed === true ? `  ${p.dim('(probed)')}` : ''
      const lines = [
        `${p.bold('AISaaS ML Providers')}  ${formatStatusCell(verdict, p)}${probeTag}`,
        '',
        ...renderTable(['PROVIDER', 'CONFIG', 'STATUS', 'ENDPOINT / DETAIL'], rows, p, {
          maxColWidth: 52,
        }),
      ]
      if (isPlainObject(data.recommended)) {
        const recParts = Object.entries(data.recommended).map(
          ([k, v]) => `${k}=${p.cyan(String(v))}`,
        )
        if (recParts.length > 0) {
          lines.push('', `  ${p.dim('Recommended:')} ${recParts.join('  |  ')}`)
        }
      }
      return lines
    }
  }

  if (commandId === 'ml.model.status') {
    const lines = [
      `${p.bold('AISaaS ML Model Job Status')}  ${formatStatusCell(String(data.status ?? verdict), p)}${dryBadge}`,
      `  Job:       ${p.cyan(String(data.jobId ?? '-'))}  |  Provider: ${p.cyan(String(data.provider ?? '-'))}`,
    ]
    if (data.kind || data.stage) {
      lines.push(
        `  Pipeline:  ${[data.kind, data.stage].filter(Boolean).map(String).join(' / ')}`,
      )
    }
    if (isPlainObject(data.metrics)) {
      const m = data.metrics
      const parts: string[] = []
      if (m.initial_loss !== undefined && m.final_loss !== undefined) {
        parts.push(`loss ${String(m.initial_loss)} -> ${p.green(String(m.final_loss))}`)
      } else if (m.mean_loss !== undefined) {
        parts.push(`loss ${String(m.mean_loss)}`)
      }
      if (m.gpu) parts.push(`gpu=${String(m.gpu)}`)
      if (typeof m.duration_sec === 'number') parts.push(`${m.duration_sec}s`)
      if (typeof m.adapter_bytes === 'number' && m.adapter_bytes > 0) {
        parts.push(`weights=${formatBytesHuman(m.adapter_bytes)}`)
      }
      if (typeof m.optimizer_steps === 'number') parts.push(`steps=${m.optimizer_steps}`)
      if (parts.length > 0) {
        lines.push(`  Metrics:   ${parts.join('  |  ')}`)
      }
    }
    if (data.fineTunedModel) {
      lines.push(`  Model:     ${p.green(String(data.fineTunedModel))}`)
    }
    if (data.checkpointUri) {
      lines.push(`  Checkpoint: ${String(data.checkpointUri)}`)
    }
    if (data.artifactTag || data.artifactUri) {
      lines.push(
        `  Artifact:  ${String(data.artifactTag ?? '-')}${data.artifactUri ? ` (${String(data.artifactUri)})` : ''}`,
      )
    }
    if (data.error) {
      lines.push(`  ${p.red('Error:')}     ${String(data.error)}`)
    }
    if (data.cancelled === true) {
      lines.push(`  ${p.yellow('Cancelled:')} true`)
    }
    if (data.stubRunner === true) {
      lines.push(`  ${p.yellow('Warning:')}   Modal job ran in stub_runner mode (no live LoRA weights produced)`)
    }
    return lines
  }

  if (commandId === 'ml.model.list' && Array.isArray(data.models)) {
    const models = data.models.filter(isPlainObject)
    const lines = [
      `${p.bold('AISaaS ML Models')}  ${formatStatusCell(verdict, p)}  ${p.dim(`(${models.length} model(s))`)}`,
    ]
    if (models.length > 0) {
      lines.push(
        '',
        ...renderTable(
          ['PROVIDER', 'MODEL / CHECKPOINT', 'OWNER', 'STATUS'],
          models.map((m) => [
            p.cyan(String(m.provider ?? '-')),
            p.bold(String(m.id ?? '-')),
            String(m.owner ?? '-'),
            formatStatusCell(String(m.status ?? '-'), p),
          ]),
          p,
          { maxColWidth: 44 },
        ),
      )
    } else {
      lines.push('', `  ${p.dim('No remote models found.')}`)
    }
    return lines
  }

  if (commandId === 'ml.model.test' && typeof data.model === 'string') {
    const usage = isPlainObject(data.usage) ? data.usage : null
    const lines = [
      `${p.bold('AISaaS ML Model Inference Test')}  ${formatStatusCell(verdict, p)}${dryBadge}`,
      `  Model:     ${p.cyan(data.model)}  |  Provider: ${p.cyan(String(data.provider ?? '-'))}`,
      `  Latency:   ${String(data.latencyMs ?? 0)}ms${usage ? `  |  Tokens: ${String(usage.promptTokens ?? 0)} in / ${String(usage.completionTokens ?? 0)} out` : ''}${data.jsonValid !== null && data.jsonValid !== undefined ? `  |  JSON: ${data.jsonValid ? p.green('valid') : p.red('invalid')}` : ''}`,
    ]
    if (typeof data.content === 'string' && data.content.length > 0) {
      lines.push('', `  ${p.dim('Output:')}`, `  ${data.content.slice(0, 600)}`)
    }
    return lines
  }

  if (commandId === 'ml.provider.deploy') {
    const lines = [
      `${p.bold('AISaaS ML Provider Deploy')}  ${formatStatusCell(data.deployed ? 'deployed' : verdict, p)}${dryBadge}`,
      `  Provider:  ${p.cyan(String(data.provider ?? 'modal'))}  |  GPU: ${p.cyan(String(data.gpuSpec ?? '-'))}`,
    ]
    if (data.endpointUrl) {
      lines.push(`  Endpoint:  ${p.green(String(data.endpointUrl))}`)
    }
    if (data.consoleSynced !== undefined) {
      lines.push(`  Console:   ${data.consoleSynced ? p.green('synced (modal-ml)') : p.dim('not synced')}`)
    }
    return lines
  }

  if (commandId === 'ml.model.eval') {
    const metrics = isPlainObject(data.metrics) ? data.metrics : isPlainObject(data.summary) ? data.summary : null
    const checks = Array.isArray(data.gates)
      ? data.gates.filter(isPlainObject)
      : Array.isArray(data.checks)
        ? data.checks.filter(isPlainObject)
        : []
    const lines = [
      `${p.bold('AISaaS ML Model Eval')}  ${formatStatusCell(verdict, p)}${dryBadge}`,
      `  Candidate: ${p.cyan(String(data.candidate ?? data.candidateId ?? '-'))}  |  Suite: ${String(data.suite ?? '-')}`,
    ]
    if (metrics) {
      const mRows = Object.entries(metrics)
        .filter(([, v]) => v === null || typeof v !== 'object')
        .slice(0, 12)
        .map(([k, v]) => [p.cyan(k), String(v ?? '-')])
      if (mRows.length > 0) {
        lines.push('', ...renderTable(['METRIC', 'VALUE'], mRows, p, { maxColWidth: 36 }))
      }
    }
    if (checks.length > 0) {
      lines.push(
        '',
        ...renderTable(
          ['GATE', 'STATUS', 'DETAIL'],
          checks.map((c) => [
            p.cyan(String(c.name ?? c.id ?? c.metric ?? '-')),
            formatStatusCell(Boolean(c.passed ?? c.ok ?? c.pass), p),
            String(c.detail ?? c.reason ?? '-'),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      )
    }
    return lines
  }

  if (commandId.startsWith('ml.dataset.') || commandId.startsWith('ml.model.')) {
    const title = commandId
      .split('.')
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ')
    const lines: string[] = [
      `${p.bold(`AISaaS ${title}`)}  ${formatStatusCell(verdict, p)}${dryBadge}`,
    ]
    const scalarEntries = Object.entries(data)
      .filter(([k, v]) => !k.startsWith('_') && (v === null || typeof v !== 'object'))
      .slice(0, 10)
    if (scalarEntries.length > 0) {
      lines.push('')
      lines.push(
        ...renderTable(
          ['FIELD', 'VALUE'],
          scalarEntries.map(([k, v]) => [p.cyan(k), String(v ?? '-')]),
          p,
          { maxColWidth: 36 },
        ),
      )
    }
    const issues = Array.isArray(data.issues)
      ? data.issues
      : Array.isArray(data.violations)
        ? data.violations
        : []
    if (issues.length > 0) {
      lines.push('', p.bold(`Issues (${issues.length})`))
      for (const item of issues.slice(0, 12)) {
        lines.push(`  ${p.yellow('!')} ${isPlainObject(item) ? JSON.stringify(item) : String(item)}`)
      }
    }
    return lines
  }

  return null
}

export function renderDiscoverCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  if (commandId === 'discover.keywords' || commandId === 'discover.suggest') {
    const list = (
      Array.isArray(data.keywords)
        ? data.keywords
        : Array.isArray(data.suggestions)
          ? data.suggestions
          : Array.isArray(data.items)
            ? data.items
            : null
    )?.filter(isPlainObject)
    if (list && list.length > 0) {
      return [
        `${p.bold(`AISaaS ${commandId === 'discover.keywords' ? 'Keyword Metrics' : 'Keyword Suggestions'}`)}  ${p.dim(`(${list.length} items)`)}`,
        '',
        ...renderTable(
          ['KEYWORD', 'VOL', 'KD', 'CPC', 'INTENT'],
          list.slice(0, 25).map((k) => [
            p.cyan(String(k.keyword ?? k.query ?? k.term ?? '-')),
            String(k.search_volume ?? k.volume ?? '-'),
            String(k.keyword_difficulty ?? k.kd ?? '-'),
            k.cpc !== undefined && k.cpc !== null ? `$${String(k.cpc)}` : '-',
            String(k.intent ?? k.competition ?? '-'),
          ]),
          p,
          { maxColWidth: 38 },
        ),
      ]
    }
  }

  if (commandId === 'discover.serp') {
    const list = (
      Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.organic)
          ? data.organic
          : Array.isArray(data.items)
            ? data.items
            : null
    )?.filter(isPlainObject)
    if (list && list.length > 0) {
      return [
        `${p.bold('AISaaS Discover SERP')}  ${p.dim(`(query=${String(data.query ?? data.keyword ?? '-')}  ${list.length} results)`)}`,
        '',
        ...renderTable(
          ['POS', 'DOMAIN', 'TITLE'],
          list.slice(0, 20).map((r, idx) => [
            String(r.position ?? r.rank ?? idx + 1),
            p.cyan(String(r.domain ?? r.host ?? '-')),
            String(r.title ?? r.url ?? '-'),
          ]),
          p,
          { maxColWidth: 34 },
        ),
      ]
    }
  }

  if (commandId === 'discover.domain') {
    const list = (
      Array.isArray(data.domains)
        ? data.domains
        : Array.isArray(data.results)
          ? data.results
          : null
    )?.filter(isPlainObject)
    if (list && list.length > 0) {
      return [
        `${p.bold('AISaaS Domain Availability')}  ${p.dim(`(${list.length} checked)`)}`,
        '',
        ...renderTable(
          ['DOMAIN', 'STATUS', 'DETAIL'],
          list.slice(0, 25).map((d) => [
            p.cyan(String(d.domain ?? d.name ?? '-')),
            formatStatusCell(
              typeof d.available === 'boolean' ? (d.available ? 'available' : 'taken') : String(d.status ?? '-'),
              p,
            ),
            String(d.price ?? d.registrar ?? d.reason ?? '-'),
          ]),
          p,
          { maxColWidth: 36 },
        ),
      ]
    }
  }

  if (commandId.startsWith('discover.wiki.')) {
    const rowsSource = (
      Array.isArray(data.hits)
        ? data.hits
        : Array.isArray(data.topics)
          ? data.topics
          : Array.isArray(data.sources)
            ? data.sources
            : Array.isArray(data.runs)
              ? data.runs
              : Array.isArray(data.issues)
                ? data.issues
                : null
    )?.filter(isPlainObject)
    if (rowsSource) {
      const label = commandId.replace('discover.wiki.', 'Wiki ')
      const lines = [
        `${p.bold(`AISaaS ${label}`)}  ${formatStatusCell(verdict, p)}  ${p.dim(`(${rowsSource.length} items)`)}`,
      ]
      if (rowsSource.length > 0) {
        lines.push('')
        lines.push(
          ...renderTable(
            ['ID / SLUG', 'STATUS', 'TITLE / DETAIL'],
            rowsSource.slice(0, 25).map((r) => [
              p.cyan(String(r.slug ?? r.id ?? r.path ?? r.name ?? '-')),
              formatStatusCell(String(r.status ?? r.severity ?? r.score ?? '-'), p),
              String(r.title ?? r.summary ?? r.message ?? r.url ?? '-'),
            ]),
            p,
            { maxColWidth: 34 },
          ),
        )
      }
      return lines
    }
  }

  return null
}


export function renderConsoleAiModelsCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  const dryBadge = data.dry_run === true ? `  ${p.yellow('[DRY-RUN]')}` : ''
  const envLabel = String(data.env ?? 'production')

  if (commandId === 'console.ai.models.list' && Array.isArray(data.models)) {
    const models = data.models.filter(isPlainObject)
    const filterTag = data.gateway_filter ? `  gateway=${String(data.gateway_filter)}` : ''
    const lines = [
      `${p.bold('AISaaS Console AI Models')}  ${p.dim(`(${envLabel}${filterTag}  ${models.length} model(s))`)}`,
    ]
    if (models.length === 0) {
      lines.push('', `  ${p.dim('No models registered.')}`)
      return lines
    }
    const fmtPrice = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(2)}` : '-'
    lines.push(
      '',
      ...renderTable(
        ['GATEWAY', 'PROVIDER', 'MODEL', 'IN $/1M', 'OUT $/1M', 'ENABLED'],
        models.map((m) => [
          p.cyan(String(m.gateway_id ?? '-')),
          String(m.provider ?? '-'),
          p.bold(String(m.model_id ?? '-')),
          fmtPrice(m.input_per_1m_usd),
          fmtPrice(m.output_per_1m_usd),
          m.gateway_enabled === false ? p.yellow('disabled') : p.green('yes'),
        ]),
        p,
        { maxColWidth: 40 },
      ),
    )
    return lines
  }

  if (commandId === 'console.ai.models.set' && typeof data.model_id === 'string') {
    const action = String(data.action ?? 'updated')
    const before = isPlainObject(data.before) ? data.before : null
    const after = isPlainObject(data.after) ? data.after : null
    const fmtPair = (obj: Record<string, unknown> | null) =>
      obj ? `in=$${String(obj.input_per_1m_usd ?? '-')}  out=$${String(obj.output_per_1m_usd ?? '-')}` : '(new)'
    return [
      `${p.bold('AISaaS Console AI Model')}  ${formatStatusCell(action, p)}${dryBadge}  ${p.dim(`(${envLabel})`)}`,
      `  Gateway:  ${p.cyan(String(data.gateway_id ?? '-'))}`,
      `  Model:    ${p.bold(data.model_id)}`,
      `  Before:   ${p.dim(fmtPair(before))}`,
      `  After:    ${p.green(fmtPair(after))}`,
    ]
  }

  if (commandId === 'console.ai.models.delete' && typeof data.model_id === 'string') {
    const removed = isPlainObject(data.removed) ? data.removed : null
    return [
      `${p.bold('AISaaS Console AI Model')}  ${formatStatusCell(String(data.action ?? verdict), p)}${dryBadge}  ${p.dim(`(${envLabel})`)}`,
      `  Gateway:    ${p.cyan(String(data.gateway_id ?? '-'))}`,
      `  Removed:    ${p.yellow(data.model_id)}${removed ? `  (in=$${String(removed.input_per_1m_usd ?? '-')}, out=$${String(removed.output_per_1m_usd ?? '-')})` : ''}`,
      `  Remaining:  ${String(data.remaining_in_gateway ?? 0)} model(s) in gateway`,
    ]
  }

  return null
}

function flattenLine(val: unknown, maxLen = 90): string {
  const s = String(val ?? '')
    .replace(/\r?\n|\r/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return '-'
  if (s.length <= maxLen) return s
  return `${s.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`
}

export function renderOpsClusterCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  if (data.dry_run === true) {
    return [
      `${p.bold(commandId)}  ${p.yellow('[DRY-RUN]')}`,
      `  Method:  ${p.cyan(String(data.method ?? 'POST'))} ${String(data.path ?? '-')}`,
      ...(data.env ? [`  Env:     ${String(data.env)}`] : []),
    ]
  }

  if (commandId === 'ops.cluster.status') {
    const kpis = isPlainObject(data.kpis) ? data.kpis : {}
    const agents = Array.isArray(data.agents) ? data.agents.filter(isPlainObject) : []
    const cats = Array.isArray(data.categories) ? data.categories.filter(isPlainObject) : []
    const dispatches = Array.isArray(data.recent_dispatches)
      ? data.recent_dispatches.filter(isPlainObject)
      : []
    const lines: string[] = [
      `${p.bold('AISaaS Agent Cluster')}  ${p.dim(`(online=${String(kpis.online_agents ?? agents.filter((a) => a.status === 'online').length)}  agents=${agents.length}  categories=${cats.length}  active_dispatches=${String(kpis.active_dispatches ?? 0)})`)}`,
    ]
    if (agents.length > 0) {
      lines.push('', p.bold(`Agents (${agents.length})`))
      lines.push(
        ...renderTable(
          ['AGENT', 'ROLE', 'STATUS', 'MODEL', 'RUNNER'],
          agents.slice(0, 20).map((a) => [
            p.cyan(String(a.agent_id ?? '-')),
            String(a.role ?? '-'),
            formatStatusCell(a.status ?? '-', p),
            String(a.model_profile ?? a.model_profile_id ?? '-'),
            String(a.runner_id ?? '-'),
          ]),
          p,
          { maxColWidth: 32, indent: '  ' },
        ),
      )
    } else {
      lines.push('', p.dim('  No cluster agents registered.'))
    }
    if (dispatches.length > 0) {
      lines.push('', p.bold(`Recent Dispatches (${dispatches.length})`))
      lines.push(
        ...renderTable(
          ['TICKET', 'AGENT', 'STATUS', 'DISPATCH ID'],
          dispatches.slice(0, 10).map((d) => [
            p.cyan(String(d.ticket_id ?? '-')),
            String(d.agent_id ?? '-'),
            formatStatusCell(d.status ?? '-', p),
            p.dim(String(d.dispatch_id ?? d.id ?? '-')),
          ]),
          p,
          { maxColWidth: 32, indent: '  ' },
        ),
      )
    }
    return lines
  }

  if (commandId === 'ops.cluster.category.list') {
    const cats = Array.isArray(data.categories) ? data.categories.filter(isPlainObject) : []
    const lines: string[] = [`${p.bold('AISaaS Cluster Categories')}  ${p.dim(`(${cats.length})`)}`, '']
    lines.push(
      ...renderTable(
        ['KEY', 'SKILL', 'MODE', 'ENABLED', 'ROLES'],
        cats.map((c) => [
          p.cyan(String(c.category_key ?? c.key ?? '-')),
          String(c.skill_id ?? '-'),
          String(c.execution_mode ?? c.mode ?? '-'),
          c.enabled === false ? p.yellow('disabled') : p.green('enabled'),
          Array.isArray(c.preferred_roles) ? c.preferred_roles.map(String).join(',') : '-',
        ]),
        p,
        { maxColWidth: 36 },
      ),
    )
    return lines
  }

  if (commandId === 'ops.cluster.breaker.list') {
    const breakers = Array.isArray(data.breakers) ? data.breakers.filter(isPlainObject) : []
    const lines: string[] = [
      `${p.bold('AISaaS Cluster Circuit Breakers')}  ${p.dim(`(env=${String(data.env ?? '-')}  total=${String(data.total_breakers ?? breakers.length)}  tripped=${String(data.tripped_breakers ?? 0)})`)}`,
      '',
    ]
    lines.push(
      ...renderTable(
        ['PROJECT', 'STATE', 'FAILS', 'REASON'],
        breakers.map((b) => [
          p.cyan(String(b.project_id ?? '-')),
          b.tripped === true || b.state === 'open' ? p.red('tripped') : p.green('closed'),
          `${String(b.consecutive_failures ?? 0)}/${String(b.threshold ?? '-')}`,
          flattenLine(b.last_reason ?? b.reason ?? '-', 70),
        ]),
        p,
        { maxColWidth: 40 },
      ),
    )
    return lines
  }

  if (commandId === 'ops.cluster.breaker.reset') {
    const breaker = isPlainObject(data.breaker) ? data.breaker : {}
    return [
      `${p.bold('AISaaS Cluster Breaker Reset')}  ${formatStatusCell(breaker.tripped === true ? 'tripped' : 'ok', p)}`,
      `  Project:  ${p.cyan(String(data.project_id ?? breaker.project_id ?? '-'))}`,
      `  Tripped:  ${breaker.tripped === true ? p.red('yes') : p.green('no')}`,
      ...(breaker.reset_reason ? [`  Reason:   ${flattenLine(breaker.reset_reason, 90)}`] : []),
    ]
  }

  if (commandId === 'ops.cluster.intake') {
    const action = String(data.action ?? verdict)
    const lines: string[] = [
      `${p.bold('AISaaS Cluster Intake')}  ${formatStatusCell(action, p)}`,
    ]
    if (data.ticket_id) lines.push(`  Ticket:   ${p.cyan(String(data.ticket_id))}`)
    if (typeof data.answer === 'string' && data.answer.trim()) {
      lines.push(`  Answer:   ${flattenLine(data.answer, 160)}`)
    }
    if (isPlainObject(data.clarification) && typeof data.clarification.question === 'string') {
      lines.push(`  Clarify:  ${flattenLine(data.clarification.question, 160)}`)
    }
    if (typeof data.dispatch_blocked_reason === 'string' && data.dispatch_blocked_reason.trim()) {
      lines.push(`  Blocked:  ${p.yellow(flattenLine(data.dispatch_blocked_reason, 120))}`)
    }
    if (isPlainObject(data.breaker)) {
      lines.push(
        `  Breaker:  ${String(data.breaker.project_id ?? '-')} (${data.breaker.tripped ? p.red('tripped') : p.green('closed')})`,
      )
    }
    if (isPlainObject(data.dispatch)) {
      lines.push(
        `  Dispatch: ${String(data.dispatch.dispatch_id ?? '-')} -> ${String(data.dispatch.agent_id ?? '-')} (${String(data.dispatch.status ?? '-')})`,
      )
    }
    return lines
  }

  if (commandId === 'ops.cluster.dispatch') {
    const dispatched = Array.isArray(data.dispatched) ? data.dispatched.filter(isPlainObject) : []
    const lines: string[] = [
      `${p.bold('AISaaS Cluster Dispatch')}  ${formatStatusCell(data.dispatch_blocked_reason ? 'blocked' : 'ok', p)}`,
    ]
    if (data.ticket_id) lines.push(`  Ticket:   ${p.cyan(String(data.ticket_id))}`)
    if (data.agent_id) lines.push(`  Agent:    ${String(data.agent_id)}`)
    if (typeof data.dispatch_blocked_reason === 'string' && data.dispatch_blocked_reason.trim()) {
      lines.push(`  Blocked:  ${p.yellow(flattenLine(data.dispatch_blocked_reason, 120))}`)
    }
    if (dispatched.length > 0) {
      lines.push('', p.bold(`Dispatched (${dispatched.length})`))
      lines.push(
        ...renderTable(
          ['TICKET', 'AGENT', 'STATUS'],
          dispatched.slice(0, 15).map((d) => [
            p.cyan(String(d.ticket_id ?? '-')),
            String(d.agent_id ?? '-'),
            formatStatusCell(d.status ?? 'dispatched', p),
          ]),
          p,
          { maxColWidth: 32, indent: '  ' },
        ),
      )
    }
    return lines
  }

  if (
    commandId === 'ops.cluster.register' ||
    commandId === 'ops.cluster.pause' ||
    commandId === 'ops.cluster.resume' ||
    commandId === 'ops.cluster.remove' ||
    commandId === 'ops.cluster.category.set' ||
    commandId === 'ops.cluster.dispatch.complete'
  ) {
    const label = commandId.replace(/^ops\.cluster\./, '')
    const lines: string[] = [
      `${p.bold(`AISaaS Cluster ${label}`)}  ${formatStatusCell(String(data.status ?? (data.deleted ? 'deleted' : 'ok')), p)}`,
    ]
    if (data.agent_id) lines.push(`  Agent:     ${p.cyan(String(data.agent_id))}`)
    if (data.category_key) lines.push(`  Category:  ${p.cyan(String(data.category_key))}`)
    if (data.skill_id) lines.push(`  Skill:     ${String(data.skill_id)}`)
    if (isPlainObject(data.dispatch)) {
      lines.push(
        `  Dispatch:  ${p.cyan(String(data.dispatch.dispatch_id ?? '-'))}  status=${formatStatusCell(data.dispatch.status ?? '-', p)}`,
      )
    }
    return lines
  }

  return null
}

export function renderOpsLockCommand(
  commandId: string,
  _verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  if (data.dry_run === true) {
    return [
      `${p.bold(commandId)}  ${p.yellow('[DRY-RUN]')}`,
      `  Lock Key:  ${p.cyan(String(data.lock_key ?? '-'))}`,
      `  Method:    ${String(data.method ?? 'POST')} ${String(data.path ?? '-')}`,
      `  Env:       ${String(data.env ?? '-')}`,
    ]
  }

  if (commandId === 'ops.lock.list') {
    const locks = Array.isArray(data.locks) ? data.locks.filter(isPlainObject) : []
    const lines: string[] = [
      `${p.bold('AISaaS Cloud Locks')}  ${p.dim(`(env=${String(data.env ?? '-')}  active=${String(data.active_locks ?? 0)}/${String(data.total_locks ?? locks.length)})`)}`,
      '',
    ]
    lines.push(
      ...renderTable(
        ['LOCK KEY', 'KIND', 'HOLDER', 'TOKEN', 'EXPIRES AT'],
        locks.map((l) => [
          p.cyan(String(l.lock_key ?? l.resource_key ?? '-')),
          String(l.kind ?? '-'),
          String(l.holder_id ?? l.holder_agent_id ?? l.holder_runner_id ?? '-'),
          String(l.fencing_token ?? '-'),
          String(l.expires_at ?? '-').slice(0, 19).replace('T', ' '),
        ]),
        p,
        { maxColWidth: 38 },
      ),
    )
    return lines
  }

  if (commandId === 'ops.lock.release') {
    const released = data.released !== false
    return [
      `${p.bold('AISaaS Cloud Lock Release')}  ${released ? p.green('released') : p.yellow('not_released')}`,
      `  Lock Key:  ${p.cyan(String(data.lock_key ?? '-'))}`,
      `  Env:       ${String(data.env ?? '-')}`,
      ...(data.fencing_token !== null && data.fencing_token !== undefined
        ? [`  Token:     ${String(data.fencing_token)}`]
        : []),
      ...(data.released_at ? [`  Released:  ${String(data.released_at)}`] : []),
    ]
  }

  return null
}

export function renderOpsLoops(data: Record<string, unknown>, p: Palette): string[] | null {
  const entries = Array.isArray(data.entries) ? data.entries.filter(isPlainObject) : []
  const lines: string[] = [
    `${p.bold('AISaaS LoopLogs')}  ${p.dim(`(env=${String(data.env ?? '-')}${data.project_id ? `  project=${String(data.project_id)}` : ''}${data.loop_id ? `  loop=${String(data.loop_id)}` : ''}  count=${String(data.count ?? entries.length)})`)}`,
  ]
  if (isPlainObject(data.failure_summary)) {
    const fs = data.failure_summary
    const byCode = Array.isArray(fs.by_failure_code) ? fs.by_failure_code.filter(isPlainObject) : []
    const topCodes = byCode
      .slice(0, 5)
      .map((c) => `${String(c.code ?? 'UNKNOWN')}=${String(c.count ?? 0)}`)
      .join(', ')
    lines.push(
      `  Failures:  ${p.red(String(fs.total_failures ?? 0))}${typeof fs.matched_failures === 'number' ? p.dim(` (matched=${fs.matched_failures})`) : ''}${topCodes ? `  ${p.dim(topCodes)}` : ''}`,
    )
  }
  lines.push('')
  lines.push(
    ...renderTable(
      ['LOOP', 'PROJECT', 'OUTCOME', 'CODE', 'SUMMARY'],
      entries.slice(0, 30).map((e) => [
        p.cyan(String(e.loop_id ?? '-')),
        String(e.project_id ?? '-'),
        formatStatusCell(e.outcome ?? '-', p),
        String(e.failure_code ?? '-'),
        flattenLine(e.summary ?? e.command_id ?? e.error_message ?? '-', 80),
      ]),
      p,
      { maxColWidth: 32 },
    ),
  )
  return lines
}

export function renderOpsPatrolCommand(
  commandId: string,
  verdict: string,
  data: Record<string, unknown>,
  p: Palette,
): string[] | null {
  if (commandId === 'ops.patrol.loops') {
    const logs = Array.isArray(data.logs) ? data.logs.filter(isPlainObject) : []
    const summary = isPlainObject(data.summary) ? data.summary : null
    const lines: string[] = [
      `${p.bold('AISaaS Patrol Loops')}  ${p.dim(`(count=${String(data.count ?? logs.length)})`)}`,
    ]
    if (summary) {
      lines.push(
        `  Total: ${String(summary.total_logs ?? data.count ?? 0)}  ${summary.by_failure_code ? p.dim(`failures=${JSON.stringify(summary.by_failure_code).slice(0, 90)}`) : ''}`,
      )
    }
    if (logs.length > 0) {
      lines.push('')
      lines.push(
        ...renderTable(
          ['LOOP', 'PROJECT', 'OUTCOME', 'CODE', 'SUMMARY'],
          logs.slice(0, 25).map((l) => [
            p.cyan(String(l.loop_id ?? '-')),
            String(l.project_id ?? '-'),
            formatStatusCell(l.outcome ?? '-', p),
            String(l.failure_code ?? '-'),
            flattenLine(l.summary ?? l.command_id ?? '-', 80),
          ]),
          p,
          { maxColWidth: 30 },
        ),
      )
    }
    return lines
  }

  if (commandId === 'ops.patrol.agent.list') {
    const agents = Array.isArray(data.agents) ? data.agents.filter(isPlainObject) : []
    const lines: string[] = [
      `${p.bold('AISaaS Patrol Agents')}  ${p.dim(`(${agents.length})`)}`,
      '',
      ...renderTable(
        ['AGENT', 'ROLE', 'STATUS', 'MODEL', 'QUOTA'],
        agents.map((a) => [
          p.cyan(String(a.agent_id ?? '-')),
          String(a.role ?? '-'),
          formatStatusCell(a.status ?? '-', p),
          String(a.model_profile_id ?? a.model_profile ?? '-'),
          String(a.quota_group ?? '-'),
        ]),
        p,
        { maxColWidth: 32 },
      ),
    ]
    return lines
  }

  if (commandId === 'ops.patrol.agent.locks') {
    const localLocks = Array.isArray(data.local_locks) ? data.local_locks.filter(isPlainObject) : []
    const remoteLocks = Array.isArray(data.remote_locks)
      ? data.remote_locks.filter(isPlainObject)
      : Array.isArray(data.locks)
        ? data.locks.filter(isPlainObject)
        : []
    const lines: string[] = [
      `${p.bold('AISaaS Patrol Locks')}  ${p.dim(`(local=${localLocks.length}  remote=${remoteLocks.length})`)}`,
    ]
    if (remoteLocks.length > 0) {
      lines.push('', p.bold('Remote Locks'))
      lines.push(
        ...renderTable(
          ['LOCK KEY', 'HOLDER', 'TOKEN', 'EXPIRES'],
          remoteLocks.map((l) => [
            p.cyan(String(l.lock_key ?? l.resource_key ?? '-')),
            String(l.holder_id ?? l.holder_agent_id ?? '-'),
            String(l.fencing_token ?? '-'),
            String(l.expires_at ?? '-').slice(0, 19).replace('T', ' '),
          ]),
          p,
          { maxColWidth: 36, indent: '  ' },
        ),
      )
    }
    if (localLocks.length === 0 && remoteLocks.length === 0) {
      lines.push('', p.dim('  No active locks.'))
    }
    return lines
  }

  if (commandId === 'ops.patrol.evolve.list') {
    const proposals = Array.isArray(data.proposals) ? data.proposals.filter(isPlainObject) : []
    const lines: string[] = [
      `${p.bold('AISaaS Evolution Proposals')}  ${p.dim(`(${proposals.length})`)}`,
      '',
      ...renderTable(
        ['ID', 'STATUS', 'TARGET', 'TITLE'],
        proposals.map((pr) => [
          p.cyan(String(pr.proposal_id ?? pr.id ?? '-')),
          formatStatusCell(pr.status ?? '-', p),
          String(pr.target_type ?? pr.kind ?? '-'),
          flattenLine(pr.title ?? pr.summary ?? '-', 70),
        ]),
        p,
        { maxColWidth: 32 },
      ),
    ]
    return lines
  }

  if (commandId === 'ops.patrol.init') {
    const envProbe = isPlainObject(data.environment) ? data.environment : {}
    const consoleCheck = isPlainObject(data.console) ? data.console : {}
    const codingClis = Array.isArray(envProbe.coding_clis)
      ? envProbe.coding_clis.filter(isPlainObject)
      : []
    const toolchain = Array.isArray(envProbe.toolchain)
      ? envProbe.toolchain.filter(isPlainObject)
      : []
    const nextCommands = Array.isArray(data.next_commands)
      ? data.next_commands.map(String)
      : []
    const lines: string[] = [
      `${p.bold('AISaaS Patrol Init')}  ${formatStatusCell(data.ok ? 'ready' : 'action_needed', p)}`,
      `  Runner ID: ${p.cyan(String(data.runner_id ?? '-'))}  |  Harness: ${p.bold(String(data.harness ?? '-'))}  |  Autonomy: ${p.bold(String(data.autonomy ?? 'A2'))}`,
      `  Config:    ${String(data.config_path ?? '-')} ${p.dim(`(${String(data.config_status ?? '-')})`)}`,
    ]
    if (codingClis.length > 0) {
      lines.push('', `  ${p.bold('Coding Agent CLIs:')}`)
      for (const cli of codingClis) {
        const badge = cli.available ? p.green('✓') : p.dim('✗')
        const hint = !cli.available && cli.install_hint ? `  ${p.dim(String(cli.install_hint))}` : ''
        lines.push(`    ${badge} ${String(cli.binary ?? cli.harness)}${hint}`)
      }
    }
    if (toolchain.length > 0) {
      lines.push('', `  ${p.bold('Toolchain:')}`)
      for (const tool of toolchain) {
        const badge = tool.available ? p.green('✓') : tool.required ? p.red('✗') : p.yellow('○')
        const ver = tool.version ? ` ${p.dim(String(tool.version))}` : ''
        const hint = !tool.available && tool.install_hint ? `  ${p.dim(String(tool.install_hint))}` : ''
        lines.push(`    ${badge} ${String(tool.name)}${ver}${hint}`)
      }
    }
    lines.push(
      '',
      `  ${p.bold('Console Connection:')} ${formatStatusCell(String(consoleCheck.ping_status ?? 'unknown'), p)}`,
      `    ${flattenLine(consoleCheck.message ?? '-', 120)}`,
    )
    if (consoleCheck.remediation) {
      lines.push(`    ${p.yellow('Next:')} ${String(consoleCheck.remediation)}`)
    }
    if (nextCommands.length > 0) {
      lines.push('', `  ${p.bold('Next Steps:')}`)
      for (const cmd of nextCommands) {
        lines.push(`    $ ${p.cyan(cmd)}`)
      }
    }
    return lines
  }

  if (
    commandId === 'ops.patrol.status' ||
    commandId === 'ops.patrol.evolve.gate' ||
    commandId === 'ops.patrol.eval.compare'
  ) {
    const status = String(data.status ?? data.decision ?? data.verdict ?? verdict)
    const lines: string[] = [`${p.bold(commandId)}  ${formatStatusCell(status, p)}`]
    if (data.run_id) lines.push(`  Run ID:    ${p.cyan(String(data.run_id))}`)
    if (data.proposal_id) lines.push(`  Proposal:  ${p.cyan(String(data.proposal_id))}`)
    if (typeof data.promotable === 'boolean') {
      lines.push(`  Promotable: ${data.promotable ? p.green('yes') : p.red('no')}`)
    }
    if (Array.isArray(data.reasons) && data.reasons.length > 0) {
      lines.push('  Reasons:')
      for (const r of data.reasons.slice(0, 6)) {
        lines.push(`    - ${flattenLine(r, 100)}`)
      }
    }
    return lines
  }

  return null
}
