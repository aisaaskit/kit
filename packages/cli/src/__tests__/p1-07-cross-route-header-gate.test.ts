import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateCrossRouteHeaderAlignment } from '../services/project/qa/index.js'
import { auditHeaderContainerConsistency } from '../services/project/verify.js'

describe('CLI Cross-Route Header Alignment Gate (visual.cross_route_header_shift + layout.consistent_header_container)', () => {
  it('passes when routes share identical desktop header geometry and container max-width', () => {
    const finding = evaluateCrossRouteHeaderAlignment([
      {
        path: '/',
        header_geometry: {
          brand_left_px: 104,
          nav_left_px: 245,
          header_height_px: 52,
          container_max_width: '1280px',
        },
      },
      {
        path: '/manage',
        header_geometry: {
          brand_left_px: 104,
          nav_left_px: 245,
          header_height_px: 52,
          container_max_width: '1280px',
        },
      },
      {
        path: '/portal/ic_client_link',
        header_geometry: null, // client portal intentionally hides SiteHeader
      },
    ])
    expect(finding).not.toBeNull()
    expect(finding?.id).toBe('visual.cross_route_header_shift')
    expect(finding?.passed).toBe(true)
    expect(finding?.status).toBe('pass')
  })

  it('fails with exact pixel shift when switching / -> /manage jumps left margin by 124px', () => {
    const finding = evaluateCrossRouteHeaderAlignment([
      {
        path: '/',
        header_geometry: {
          brand_left_px: 44,
          nav_left_px: 185,
          header_height_px: 52,
          container_max_width: '1400px',
        },
      },
      {
        path: '/manage',
        header_geometry: {
          brand_left_px: 168,
          nav_left_px: 309,
          header_height_px: 52,
          container_max_width: '1152px',
        },
      },
    ])
    expect(finding).not.toBeNull()
    expect(finding?.id).toBe('visual.cross_route_header_shift')
    expect(finding?.passed).toBe(false)
    expect(finding?.severity).toBe('error')
    expect(finding?.message).toContain('/manage')
    expect(finding?.message).toContain('124px')
    expect(finding?.message).toContain('1400px vs 1152px')
  })

  it('proactively catches container max-width mismatch even on a 1024px viewport where brandLeft is equal', () => {
    const finding = evaluateCrossRouteHeaderAlignment([
      {
        path: '/',
        header_geometry: {
          brand_left_px: 24,
          nav_left_px: 165,
          header_height_px: 52,
          container_max_width: '1400px',
        },
      },
      {
        path: '/pricing',
        header_geometry: {
          brand_left_px: 24,
          nav_left_px: 165,
          header_height_px: 52,
          container_max_width: '1152px',
        },
      },
    ])
    expect(finding?.passed).toBe(false)
    expect(finding?.message).toContain('1400px vs 1152px')
  })

  it('static project verify guard flags route-conditional max-width and passes unified templates/tool-first', () => {
    const badDir = mkdtempSync(join(tmpdir(), 'aisaas-hdr-bad-'))
    try {
      mkdirSync(join(badDir, 'web/src/components'), { recursive: true })
      writeFileSync(
        join(badDir, 'web/src/components/SiteHeader.tsx'),
        `export function SiteHeader() { const containerClass = pathname === '/' ? 'max-w-[1400px]' : 'max-w-6xl'; return <header><div className={containerClass} /></header> }`,
      )
      const badAudit = auditHeaderContainerConsistency(badDir)
      expect(badAudit.passed).toBe(false)
      expect(badAudit.conditional_width_files).toContain('web/src/components/SiteHeader.tsx')
    } finally {
      rmSync(badDir, { recursive: true, force: true })
    }

    const templateDir = resolve(process.cwd(), '../../templates/tool-first')
    const templateAudit = auditHeaderContainerConsistency(templateDir)
    expect(templateAudit.passed).toBe(true)
    expect(templateAudit.header_max_width_class).toBe('max-w-[1280px]')
    expect(templateAudit.footer_max_width_class).toBe('max-w-[1280px]')
    expect(templateAudit.has_scrollbar_gutter_stable).toBe(true)
  })
})
