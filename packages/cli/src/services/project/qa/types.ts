import type { NormalizedCheckStatus } from '../../../core/envelope.js'

export const DEFAULT_DESKTOP_VIEWPORT = { width: 1280, height: 800 }

export const COMPACT_DESKTOP_VIEWPORT = { width: 1024, height: 768 } as const

export const MOBILE_VIEWPORT = { width: 390, height: 844 }

export const MOBILE_CONTEXT_OPTIONS = {
  viewport: { width: MOBILE_VIEWPORT.width, height: MOBILE_VIEWPORT.height },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
} as const

export const CLS_THRESHOLD = 0.1

export const DEFAULT_BEFORE_WAIT_MS = 300

export const MAX_BEFORE_WAIT_MS = 5000

export const DEFAULT_BEFORE_CLICK_TIMEOUT_MS = 1500

export const WALKTHROUGH_GOTO_TIMEOUT_MS = 25000

export const WALKTHROUGH_MIN_TIMEOUT_MS = 1000

export const WALKTHROUGH_MAX_TIMEOUT_MS = 120000

export const WALKTHROUGH_DEFAULT_RETRY_COUNT = 2

export const WALKTHROUGH_RETRY_BASE_DELAY_MS = 300

export const WALKTHROUGH_NETWORKIDLE_TIMEOUT_MS = 3000

export const AGENT_TEXTAREA_MIN_HEIGHT_PX = 44

export const AGENT_TOOL_OVERFLOW_TOLERANCE_PX = 2

export const ELEMENT_OVERLAP_TOLERANCE_PX = 2

export const TEXT_CLIP_TOLERANCE_PX = 2

export const MIN_VISUAL_CONTRAST_RATIO = 3.0

export const MIN_NORMAL_TEXT_CONTRAST_RATIO = 4.5

export const MIN_LARGE_TEXT_CONTRAST_RATIO = 3.0

export const DEFAULT_WALKTHROUGH_SCREENSHOT_KEEP_RUNS = 3

export const MOBILE_MIN_TAP_TARGET_PX = 36

export const MAX_HEADER_NAV_ITEMS = 8

export interface VisualBoundingBox {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface OverflowingElementSnapshot {
  selector: string
  rect: VisualBoundingBox
  overflowPx: number
}

export interface AgentToolChildOverflowSnapshot {
  summarySelector: string
  summaryRect: VisualBoundingBox
  childSelector: string
  childRect: VisualBoundingBox
}

export interface AgentOutputsToggleSnapshot {
  toggleSelector: string
  drawerSelector: string
  initialAriaExpanded: string | null
  initialDrawerVisible: boolean
  afterToggleClickAriaExpanded?: string | null
  afterToggleClickDrawerVisible?: boolean
  closeSelector?: string | null
  afterCloseClickAriaExpanded?: string | null
  afterCloseClickDrawerVisible?: boolean
  interactionTested?: boolean
}

export interface AgentComposerTextareaSnapshot {
  selector: string
  clientHeight: number
  scrollHeight: number
  clientWidth: number
  scrollWidth: number
  isEmpty: boolean
  hasPlaceholder: boolean
  rect?: VisualBoundingBox
}

export interface InteractiveElementRectSnapshot {
  id?: number
  ancestorIds?: number[]
  selector: string
  text?: string
  containerSelector?: string
  rect: VisualBoundingBox
}

export interface TextClipElementSnapshot {
  selector: string
  text?: string
  scrollWidth: number
  clientWidth: number
  overflowX?: string
  textOverflow?: string
  rect?: VisualBoundingBox
}

export interface ImageElementSnapshot {
  selector: string
  src: string
  alt?: string
  complete: boolean
  naturalWidth: number
  naturalHeight?: number
  visible?: boolean
  rect?: VisualBoundingBox
}

export interface ContrastElementSnapshot {
  selector: string
  text?: string
  color: string
  backgroundColor: string
  /** Ordered innermost-to-outermost background color layers down to the resolved opaque ancestor (or white canvas). */
  backgroundLayers?: string[]
  fontSizePx?: number
  fontWeight?: number
  rect?: VisualBoundingBox
}

export interface ZeroJsDomSnapshot {
  path: string
  viewportWidth: number
  viewportHeight: number
  documentScrollWidth: number
  documentClientWidth?: number
  hasStylesheets: boolean
  bodyFontFamily?: string
  bodyBackgroundColor?: string
  bodyColor?: string
  headerExists: boolean
  headerHeight?: number
  headerOverflowPx?: number
  rawTextLength: number
  styledElementCount: number
  hasSsrShell?: boolean
}

export interface ProseTextElementSnapshot {
  selector: string
  text: string
  tagName?: string
  rect?: VisualBoundingBox
}

export interface TapTargetSnapshot {
  selector: string
  text?: string
  tagName?: string
  inputType?: string
  rect: VisualBoundingBox
  labelRect?: VisualBoundingBox
}

export interface HeaderNavItemSnapshot {
  selector: string
  text?: string
  rect?: VisualBoundingBox
}

export interface PrimaryAboveFoldCandidateSnapshot {
  kind: 'form' | 'pricing_card' | 'primary_cta'
  selector: string
  text?: string
  rect: VisualBoundingBox
}

export interface HeaderGeometrySnapshot {
  brand_left_px: number | null
  nav_left_px: number | null
  header_height_px: number | null
  container_max_width: string | null
}

export interface ShellGeometrySnapshot {
  main_left_px: number | null
  main_width_px: number | null
  main_max_width: string | null
  aside_present: boolean
  aside_left_px: number | null
  aside_width_px: number | null
  footer_left_px: number | null
  footer_width_px: number | null
  header_container_max_width: string | null
}

export interface VisualLayoutDomSnapshot {
  viewport: 'desktop' | 'compact_desktop' | 'mobile'
  viewportWidth: number
  viewportHeight: number
  documentScrollWidth: number
  documentClientWidth?: number
  overflowingElements?: OverflowingElementSnapshot[]
  interactiveElements?: InteractiveElementRectSnapshot[]
  textClipElements?: TextClipElementSnapshot[]
  images?: ImageElementSnapshot[]
  contrastElements?: ContrastElementSnapshot[]
  proseTextNodes?: ProseTextElementSnapshot[]
  tapTargets?: TapTargetSnapshot[]
  headerNavItems?: HeaderNavItemSnapshot[]
  headerGeometry?: HeaderGeometrySnapshot | null
  shellGeometry?: ShellGeometrySnapshot | null
  primaryAboveFoldCandidates?: PrimaryAboveFoldCandidateSnapshot[]
  hasAgentChat?: boolean
  agentToolChildren?: AgentToolChildOverflowSnapshot[]
  agentOutputsToggle?: AgentOutputsToggleSnapshot | null
  agentComposerTextareas?: AgentComposerTextareaSnapshot[]
}

export interface VisualLayoutCheckFinding {
  id:
    | 'visual.horizontal_overflow'
    | 'visual.element_overlap'
    | 'visual.text_clip'
    | 'visual.broken_images'
    | 'visual.low_contrast'
    | 'visual.zero_js_fouc'
    | 'visual.raw_markdown_leak'
    | 'visual.mobile_tap_targets'
    | 'visual.header_nav_density'
    | 'visual.cross_route_header_shift'
    | 'visual.cross_route_shell_shift'
    | 'visual.above_the_fold_primary'
    | 'visual.agent_tool_summary_clip'
    | 'visual.agent_outputs_drawer_toggle'
    | 'visual.agent_composer_textarea'
  viewport: 'desktop' | 'compact_desktop' | 'mobile'
  passed: boolean
  status?: NormalizedCheckStatus
  severity: 'error' | 'warning'
  selector?: string
  message: string
  details?: Record<string, unknown>
}

export interface VisualLayoutEvaluationResult {
  passed: boolean
  horizontal_overflow: boolean
  checks: VisualLayoutCheckFinding[]
  failures: string[]
}

export type PlaywrightPageRole = 'public' | 'auth'

export interface WalkthroughBeforeClickAction {
  route: string
  selector: string
  clicked: boolean
  elapsed_ms: number
  reason?: string
}

export interface WalkthroughBeforeClickSummary {
  selectors: string[]
  total_attempts: number
  clicked: number
  skipped: number
  clicked_routes: string[]
  skipped_routes: string[]
}

export interface BrowserAuditPageTarget {
  path: string
  role: PlaywrightPageRole
}

export interface EmptyHeroSubmitProbeResult {
  detected_hero_form: boolean
  input_selector?: string
  cta_selector?: string
  clicked: boolean
  inline_validation_detected: boolean
  validation_message?: string
  api_request_count: number
  dom_mutation_count: number
  dead_click: boolean
}

export interface WalkthroughStructuredFinding {
  code: string
  severity: 'P0' | 'P1' | 'P2'
  path: string
  message: string
  details?: Record<string, unknown>
}

export interface PlaywrightWalkthroughOptions {
  url: string
  screenshotDir: string
  screenshotsDir?: string
  viewport?: { width: number; height: number }
  compactDesktopCheck?: boolean
  mobileCheck?: boolean
  zeroJsCheck?: boolean
  authCookie?: string
  projectDir?: string
  routes?: Array<string | BrowserAuditPageTarget>
  extraPaths?: Array<string | BrowserAuditPageTarget>
  beforeClick?: string | readonly string[]
  beforeWaitMs?: number
  beforeClickTimeoutMs?: number
  timeoutMs?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  emptyHeroProbe?: boolean
  env?: 'local' | 'sandbox' | 'production'
  probeFourState?: boolean
  allowProdInteraction?: boolean
  playwrightLoader?: () => Promise<any>
}

export interface PlaywrightFailedRequest {
  url: string
  status: number
  method?: string
}

export interface PlaywrightPageAudit {
  path: string
  role: PlaywrightPageRole
  url: string
  status: number | null
  cls_score: number
  cls_sources?: Array<{ selector: string; value: number }>
  console_errors: string[]
  page_errors: string[]
  failed_requests: PlaywrightFailedRequest[]
  csp_violations: string[]
  hidden_override_count: number
  hidden_override_selectors: string[]
  horizontal_overflow_desktop: boolean
  horizontal_overflow_mobile: boolean
  desktop_overflow: boolean
  mobile_overflow: boolean
  screenshot_path: string
  mobile_screenshot_path?: string
  verdict: 'passed' | 'failed'
  failures: string[]
  findings?: WalkthroughStructuredFinding[]
  empty_hero_probe?: EmptyHeroSubmitProbeResult
  four_state_probe?: import('./interaction-probe.js').FourStateInteractionProbeResult
  deliverable_screenshot_path?: string
  desktop_snapshot?: VisualLayoutDomSnapshot
  compact_desktop_snapshot?: VisualLayoutDomSnapshot
  mobile_snapshot?: VisualLayoutDomSnapshot
  zero_js_snapshot?: ZeroJsDomSnapshot
  header_geometry?: HeaderGeometrySnapshot | null
  shell_geometry?: ShellGeometrySnapshot | null
  visual_layout_checks?: VisualLayoutCheckFinding[]
  before_click_actions?: WalkthroughBeforeClickAction[]
}

export type PlaywrightWalkthroughResult =
  | {
      available: false
      reason: 'playwright_not_installed'
      hint: string
    }
  | {
      available: true
      url: string
      viewport: { width: number; height: number }
      verdict: 'passed' | 'failed'
      authenticated?: boolean
      console_errors: string[]
      page_errors: string[]
      failed_requests: PlaywrightFailedRequest[]
      csp_violations: string[]
      hidden_override_count: number
      hidden_override_selectors: string[]
      cls_score: number
      horizontal_overflow_desktop: boolean
      horizontal_overflow_mobile: boolean
      desktop_overflow: boolean
      mobile_overflow: boolean
      screenshot_path: string
      mobile_screenshot_path?: string
      screenshots: string[]
      chromium_path?: string
      failures: string[]
      findings?: WalkthroughStructuredFinding[]
      selected_routes?: string[]
      visual_layout_checks?: VisualLayoutCheckFinding[]
      pages?: PlaywrightPageAudit[]
      root_audit?: PlaywrightPageAudit
      four_state_probes?: import('./interaction-probe.js').FourStateInteractionProbeResult[]
      skipped_non_html_paths?: string[]
      before_click_actions?: WalkthroughBeforeClickAction[]
      before_click_summary?: WalkthroughBeforeClickSummary
    }

export interface PlaywrightBrowserLike {
  newContext?: (opts?: Record<string, unknown>) => Promise<PlaywrightContextLike>
  newPage?: () => Promise<PlaywrightPageLike>
  close: () => Promise<void>
}

export interface PlaywrightRouteLike {
  request: () => { url: () => string; headers: () => Record<string, string>; resourceType?: () => string }
  continue: (overrides?: { headers?: Record<string, string> }) => Promise<void>
  fulfill?: (response: { status?: number; contentType?: string; body?: string }) => Promise<void>
}

export interface PlaywrightContextLike {
  newPage: () => Promise<PlaywrightPageLike>
  route?: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>
  addCookies?: (cookies: Array<{ name: string; value: string; url: string }>) => Promise<void>
  clearCookies?: () => Promise<void>
  close?: () => Promise<void>
}

interface PlaywrightLocatorLike {
  first?: () => PlaywrightLocatorLike
  waitFor?: (opts?: { state?: 'visible' | 'attached' | 'detached' | 'hidden'; timeout?: number }) => Promise<void>
  isVisible?: (opts?: { timeout?: number }) => Promise<boolean>
  click: (opts?: { timeout?: number }) => Promise<void>
}

export interface PlaywrightPageLike {
  on: (event: string, listener: (...args: any[]) => void) => void
  addInitScript?: (script: string | (() => void)) => Promise<void>
  setExtraHTTPHeaders?: (headers: Record<string, string>) => Promise<void>
  route?: (url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void) => Promise<void>
  setViewportSize?: (size: { width: number; height: number }) => Promise<void>
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  waitForLoadState?: (state: string, opts?: Record<string, unknown>) => Promise<void>
  waitForTimeout?: (timeout: number) => Promise<void>
  locator?: (selector: string) => PlaywrightLocatorLike
  evaluate: <T = unknown, A = unknown>(fn: (arg: A) => T, arg?: A) => Promise<T>
  screenshot: (opts: { path: string; fullPage?: boolean; animations?: 'disabled' | 'allow' }) => Promise<unknown>
  content?: () => Promise<string>
  request?: {
    get: (url: string, opts?: Record<string, unknown>) => Promise<{ status?: () => number }>
  }
}

export interface PlaywrightModuleLike {
  chromium: {
    launch: (opts?: Record<string, unknown>) => Promise<PlaywrightBrowserLike>
    executablePath?: () => string
  }
}

export interface VisualWarningGroup {
  id: string
  count: number
  pages: string[]
  viewports: string[]
  message: string
}

export interface ParsedAuthCookie {
  name: string
  value: string
  url: string
}

export interface ClassifiedAppGraphPages {
  html_pages: string[]
  non_html_paths: string[]
  dynamic_paths: string[]
}

export interface DynamicRouteSampleGroup {
  pattern: string
  sampled: string[]
  total: number
  omitted: string[]
}

export interface SampleDynamicPagesResult {
  targets: BrowserAuditPageTarget[]
  groups: DynamicRouteSampleGroup[]
  omitted_paths: string[]
}

export interface StaleDistCheckResult {
  stale: boolean
  reason: 'fresh' | 'dist_missing' | 'source_newer_than_dist' | 'no_frontend_sources'
  dist_exists: boolean
  newest_source_mtime_ms: number | null
  newest_dist_mtime_ms: number | null
  stale_file_count: number
  stale_files_sample: string[]
}

export interface ServeDistFreshnessResult {
  stale_dist_detected: boolean
  rebuilt_stale_dist: boolean
  stale_files_sample: string[]
  build_command?: string
  warning?: string
  check: StaleDistCheckResult
}

export interface EphemeralServerMeta {
  authCookie?: string
  authUserId?: string
}

export interface FaviconProbeOutcome {
  status: number | null
  cause?: string
}

export interface PricingParityFinding {
  id: string
  severity: 'error' | 'warning'
  message: string
  evidence: Record<string, unknown>
}

export interface PricingParityReport {
  origin: string
  pages_checked: Array<{ path: string; url: string; status_code: number; ok: boolean }>
  findings: PricingParityFinding[]
  passed: boolean
  summary: string
}

export interface McpComplianceCheck {
  id: string
  passed: boolean
  status?: NormalizedCheckStatus
  skipped?: boolean
  severity: 'error' | 'warning'
  status_code: number
  message: string
  details?: Record<string, unknown>
}

export interface McpComplianceReport {
  url: string
  passed: boolean
  protocol_version: string | null
  server_name: string | null
  registry_slug: string | null
  tools_count: number
  tools: string[]
  checks: McpComplianceCheck[]
  latency_ms: number
}

export interface YamlJourneyStepResult {
  index: number
  action: string
  target: string
  passed: boolean
  verification_status?: 'passed' | 'failed' | 'unverified'
  reason_code?: string
  status?: number
  detail: string
}

export interface YamlJourneyExecutionResult {
  passed: boolean
  verification_status?: 'passed' | 'failed' | 'unverified'
  reason_code?: string
  steps_executed: number
  steps_passed: number
  steps_unverified?: number
  steps: YamlJourneyStepResult[]
  detail: string
}

export interface MachineEndpointCheckResult {
  path: string
  url: string
  status: number
  passed: boolean
  content_type?: string | null
  redirect_location?: string | null
  message: string
}

export interface WalkthroughArtifactUploadReceipt {
  enabled: boolean
  authorized: boolean
  destination_env: 'sandbox' | 'production' | null
  destination_url: string | null
  allowed_kinds: Array<'walkthrough_screenshot' | 'raw_log'>
  max_screenshots: number
  max_artifact_bytes: number
  redaction_policy: string
  redactions_count: number
  attempted: number
  succeeded: number
  failed: number
  total_bytes_attempted: number
  total_bytes_uploaded: number
  skipped_reason: string | null
  failures: Array<{ kind: string; filename: string; reason: string }>
}
