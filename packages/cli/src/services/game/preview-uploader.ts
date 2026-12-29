import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { DistributionChannel } from '@aisaaskit/game-sdk'
import type { PublishGameRequest } from './publish.js'

export interface PreviewExecResult {
  status: number | null
  stdout: string
  stderr: string
}

export type PreviewExecRunner = (bin: string, args: string[], cwd: string) => PreviewExecResult

export interface ResolvePreviewUploaderOptions {
  projectDir: string
  slug: string
  channel: DistributionChannel
  version?: string
  env?: NodeJS.ProcessEnv
  whichBinary?: (binaryName: string, projectDir: string, env: NodeJS.ProcessEnv) => string | null
  execRunner?: PreviewExecRunner
}

interface ChannelUploadConfig {
  wx?: { appid?: string; privateKeyPath?: string; robot?: number | string; version?: string }
  tt?: { enabled?: boolean; version?: string }
  xhs?: { enabled?: boolean; version?: string }
  itch?: { user?: string; target?: string; channel?: string }
}

function readUploadConfig(projectDir: string): ChannelUploadConfig {
  const cfgPath = resolve(projectDir, '.aisaas', 'game-upload.json')
  if (!existsSync(cfgPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ChannelUploadConfig)
      : {}
  } catch {
    return {}
  }
}

function readProjectConfigAppId(buildDir: string): string | null {
  const cfgPath = join(buildDir, 'project.config.json')
  if (!existsSync(cfgPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    const appid = typeof parsed.appid === 'string' ? parsed.appid.trim() : ''
    if (!appid || /^(?:touristappid|testappid|xhs_test_appid)$/i.test(appid)) return null
    return appid
  } catch {
    return null
  }
}

function defaultWhichBinary(
  binaryName: string,
  projectDir: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const localBin = resolve(projectDir, 'node_modules', '.bin', binaryName)
  if (existsSync(localBin)) return localBin

  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, binaryName)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function defaultExecRunner(bin: string, args: string[], cwd: string): PreviewExecResult {
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 120_000,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function resolveChannelBuildDir(
  projectDir: string,
  slug: string,
  channel: DistributionChannel,
): string | null {
  const subdirs =
    channel === 'wx'
      ? ['wechatgame', 'wx']
      : channel === 'tt'
        ? ['bytedance', 'tt']
        : channel === 'xhs'
          ? ['xiaohongshu', 'xhs']
          : ['web', 'web-mobile']

  const candidates = [
    ...subdirs.map((sub) => resolve(projectDir, 'games', slug, 'build', sub)),
    ...subdirs.map((sub) => resolve(projectDir, 'site', 'games', slug, 'play', 'build', sub)),
    ...subdirs.map((sub) => resolve(projectDir, '..', 'chaoschemy-cocos', 'games', slug, 'build', sub)),
    resolve(projectDir, 'games', slug, 'dist'),
    resolve(projectDir, 'site', 'games', slug, 'play', 'dist'),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

/**
 * Resolves a real local CLI `previewUploader` adapter for `wx`, `tt`, `xhs`, or `itch`
 * only when all required credentials, build artifacts, and vendor binaries are present.
 * Returns `undefined` otherwise so `publishGame()` honestly reports `uploaderConfigured: false`.
 */
export function resolveConfiguredPreviewUploader(
  opts: ResolvePreviewUploaderOptions,
): PublishGameRequest['previewUploader'] {
  const env = opts.env ?? process.env
  const which = opts.whichBinary ?? defaultWhichBinary
  const exec = opts.execRunner ?? defaultExecRunner
  const cfg = readUploadConfig(opts.projectDir)
  const version = opts.version?.trim() || '1.0.0'

  if (opts.channel === 'wx') {
    const buildDir = resolveChannelBuildDir(opts.projectDir, opts.slug, 'wx')
    const bin = which('miniprogram-ci', opts.projectDir, env)
    const appid =
      env.WX_MINIGAME_APPID?.trim() ||
      cfg.wx?.appid?.trim() ||
      (buildDir ? readProjectConfigAppId(buildDir) : null)
    const rawKeyPath =
      env.WX_MINIGAME_PRIVATE_KEY_PATH?.trim() || cfg.wx?.privateKeyPath?.trim() || ''
    const keyPath = rawKeyPath ? resolve(opts.projectDir, rawKeyPath) : ''
    if (!buildDir || !bin || !appid || !keyPath || !existsSync(keyPath)) {
      return undefined
    }
    const robot = String(env.WX_MINIGAME_ROBOT ?? cfg.wx?.robot ?? 1)
    const uv = cfg.wx?.version?.trim() || version
    return () => {
      const res = exec(
        bin,
        ['upload', '--pp', buildDir, '--pkp', keyPath, '--appid', appid, '--uv', uv, '-r', robot],
        opts.projectDir,
      )
      return { uploaded: res.status === 0, previewVersion: uv }
    }
  }

  if (opts.channel === 'tt') {
    const buildDir = resolveChannelBuildDir(opts.projectDir, opts.slug, 'tt')
    const bin = which('bytedance-minigame-cli', opts.projectDir, env)
    const enabled = Boolean(env.TT_MINIGAME_TOKEN?.trim() || cfg.tt?.enabled === true)
    if (!buildDir || !bin || !enabled) return undefined
    const uv = cfg.tt?.version?.trim() || version
    return () => {
      const res = exec(
        bin,
        ['upload', '--project', buildDir, '--version', uv],
        opts.projectDir,
      )
      return { uploaded: res.status === 0, previewVersion: uv }
    }
  }

  if (opts.channel === 'xhs') {
    const buildDir = resolveChannelBuildDir(opts.projectDir, opts.slug, 'xhs')
    const bin = which('xhs-minigame-cli', opts.projectDir, env)
    const enabled = Boolean(env.XHS_MINIGAME_TOKEN?.trim() || cfg.xhs?.enabled === true)
    if (!buildDir || !bin || !enabled) return undefined
    const uv = cfg.xhs?.version?.trim() || version
    return () => {
      const res = exec(
        bin,
        ['upload', '--project', buildDir, '--version', uv],
        opts.projectDir,
      )
      return { uploaded: res.status === 0, previewVersion: uv }
    }
  }

  if (opts.channel === 'itch') {
    const zipCandidate = resolve(opts.projectDir, '.aisaas', 'packages', `${opts.slug}-itch.zip`)
    const artifact = existsSync(zipCandidate)
      ? zipCandidate
      : resolveChannelBuildDir(opts.projectDir, opts.slug, 'itch')
    const customBin = env.BUTLER_BIN?.trim()
    const bin =
      customBin && existsSync(customBin)
        ? customBin
        : which('butler', opts.projectDir, env)
    const target =
      cfg.itch?.target?.trim() ||
      (() => {
        const user = env.ITCH_USER?.trim() || cfg.itch?.user?.trim()
        if (!user) return ''
        const itchChannel = env.ITCH_CHANNEL?.trim() || cfg.itch?.channel?.trim() || 'html5'
        return `${user}/${opts.slug}:${itchChannel}`
      })()
    if (!artifact || !bin || !target) return undefined
    return () => {
      const res = exec(bin, ['push', artifact, target], opts.projectDir)
      return { uploaded: res.status === 0, previewVersion: `${version}:${target}` }
    }
  }

  return undefined
}
