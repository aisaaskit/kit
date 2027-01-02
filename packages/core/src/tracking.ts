import { z } from 'zod'
import {
  TrackingDestination,
  TrackingDestinationSchema,
  TrackingSource,
  TrackingSourceSchema,
} from './tracking-schemas.js'
import { AisaasError } from './errors.js'
import { canonicalJson, sha256Hex } from './sha256.js'

export interface TrackingEventDefinition<TProps extends z.ZodTypeAny = z.ZodTypeAny> {
  source: TrackingSource
  passive: boolean
  properties: TProps
  destinations: TrackingDestination[]
  description?: string
}

export interface TrackingEntityMeta {
  version?: string
  kind?: string
  [key: string]: unknown
}

export interface TrackingEntitiesConfig {
  registry?: string
  items?: Record<string, TrackingEntityMeta>
}

export interface TrackingSpec<
  TEvents extends Record<string, TrackingEventDefinition> = Record<string, TrackingEventDefinition>,
> {
  entities?: TrackingEntitiesConfig
  events: TEvents
}

export type TrackingEventMapOf<TDef> =
  TDef extends TrackingRegistry<infer TEvents>
    ? TEvents
    : TDef extends TrackingSpec<infer TEvents>
      ? TEvents
      : TDef extends Record<string, TrackingEventDefinition>
        ? TDef
        : Record<string, TrackingEventDefinition>

export type TrackingEventName<TDef> = Extract<keyof TrackingEventMapOf<TDef>, string>

export type TrackingClientEventName<TDef> = {
  [K in TrackingEventName<TDef>]: TrackingEventMapOf<TDef>[K]['source'] extends 'server'
    ? never
    : K
}[TrackingEventName<TDef>]

export type TrackingEventProps<
  TDef,
  TName extends TrackingEventName<TDef>,
> = TrackingEventMapOf<TDef>[TName] extends TrackingEventDefinition<infer TSchema>
  ? z.input<TSchema>
  : Record<string, unknown>

export interface TrackingValidationResult<TData = Record<string, unknown>> {
  ok: boolean
  data?: TData
  error?: string
}

export interface CompiledClientValidator {
  readonly allowedEvents: readonly string[]
  validate(eventName: string, properties: unknown): TrackingValidationResult
}

export interface CompiledServerWhitelist {
  readonly allowedEvents: readonly string[]
  readonly clientAllowedEvents: readonly string[]
  readonly serverAllowedEvents: readonly string[]
  readonly entityIds: readonly string[]
  hasEvent(eventName: string): boolean
  hasEntity(entityId: string, version?: string): boolean
  validate(
    eventName: string,
    properties: unknown,
    origin?: 'client' | 'server',
  ): TrackingValidationResult
}

export interface CompiledTrackingArtifacts {
  readonly clientValidator: CompiledClientValidator
  readonly serverWhitelist: CompiledServerWhitelist
  readonly dashboardPassiveEvents: readonly string[]
  readonly dashboardActiveEvents: readonly string[]
  readonly ga4Events: readonly string[]
  readonly digest: string
}

export interface TrackingRegistry<
  TEvents extends Record<string, TrackingEventDefinition> = Record<string, TrackingEventDefinition>,
> {
  readonly spec: TrackingSpec<TEvents>
  readonly eventNames: readonly string[]
  readonly passiveEvents: readonly string[]
  readonly activeEvents: readonly string[]
  validateEvent(
    eventName: string,
    properties: unknown,
    origin?: 'client' | 'server',
  ): TrackingValidationResult
  hasEntity(entityId: string, version?: string): boolean
  compileArtifacts(): CompiledTrackingArtifacts
}

const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]*$/

/**
 * Well-known browser/system envelope keys attached by first-party tracking helpers.
 * Preserved onto validated `props` when present as valid primitives even if a caller's
 * Zod object schema strips unknown keys by default.
 */
export const SYSTEM_ENVELOPE_PROP_KEYS = [
  'device_class',
  'session_id',
  'referrer',
  'path',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'placement',
  'acquisition_type',
  'first_touch_content_id',
  'ref_share_id',
  'cross_domain_vid',
  'channel',
  'qa',
  'is_qa',
  'first_touch_utm_source',
] as const

export const MAX_SYSTEM_ENVELOPE_STRING_LENGTH = 2048

function isValidSystemEnvelopePrimitive(val: unknown): val is string | boolean | number {
  return (
    typeof val === 'string' ||
    typeof val === 'boolean' ||
    (typeof val === 'number' && Number.isFinite(val))
  )
}

function normalizeSystemEnvelopeValue(val: string | boolean | number): string | boolean | number {
  if (typeof val === 'string' && val.length > MAX_SYSTEM_ENVELOPE_STRING_LENGTH) {
    return val.slice(0, MAX_SYSTEM_ENVELOPE_STRING_LENGTH)
  }
  return val
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

const SYSTEM_ENVELOPE_KEY_SET = new Set<string>(SYSTEM_ENVELOPE_PROP_KEYS)

function extractTopLevelSchemaKeys(schema: z.ZodTypeAny, seen = new WeakSet<object>()): Set<string> | null {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return null
  seen.add(schema)
  const def = (schema as unknown as { _def?: Record<string, unknown> })._def
  if (!def) return null
  const typeName = def.typeName
  if (typeName === 'ZodObject') {
    const rawShape = typeof def.shape === 'function' ? (def.shape as () => Record<string, unknown>)() : def.shape
    if (isPlainObject(rawShape)) {
      return new Set(Object.keys(rawShape))
    }
    return new Set()
  }
  if (
    typeName === 'ZodEffects' &&
    def.schema &&
    typeof def.schema === 'object'
  ) {
    return extractTopLevelSchemaKeys(def.schema as z.ZodTypeAny, seen)
  }
  if (
    (typeName === 'ZodOptional' ||
      typeName === 'ZodNullable' ||
      typeName === 'ZodDefault' ||
      typeName === 'ZodReadonly' ||
      typeName === 'ZodCatch' ||
      typeName === 'ZodBranded') &&
    (def.innerType || def.type)
  ) {
    return extractTopLevelSchemaKeys((def.innerType ?? def.type) as z.ZodTypeAny, seen)
  }
  if (typeName === 'ZodPipeline' && def.in) {
    return extractTopLevelSchemaKeys(def.in as z.ZodTypeAny, seen)
  }
  if (typeName === 'ZodIntersection' && def.left && def.right) {
    const left = extractTopLevelSchemaKeys(def.left as z.ZodTypeAny, seen)
    const right = extractTopLevelSchemaKeys(def.right as z.ZodTypeAny, seen)
    if (!left && !right) return null
    return new Set([...(left ?? []), ...(right ?? [])])
  }
  if (
    (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') &&
    Array.isArray(def.options)
  ) {
    const merged = new Set<string>()
    let foundObject = false
    for (const opt of def.options) {
      const sub = extractTopLevelSchemaKeys(opt as z.ZodTypeAny, seen)
      if (sub) {
        foundObject = true
        for (const k of sub) merged.add(k)
      }
    }
    return foundObject ? merged : null
  }
  return null
}

function describeSchemaForDigest(schema: z.ZodTypeAny, depth = 0): Record<string, unknown> {
  const def = (schema as unknown as { _def?: Record<string, unknown> })?._def
  if (!def || depth > 4) {
    return { type: typeof def?.typeName === 'string' ? def.typeName : 'unknown' }
  }
  const typeName = typeof def.typeName === 'string' ? def.typeName : 'unknown'

  if (typeName === 'ZodObject') {
    const rawShape =
      typeof def.shape === 'function'
        ? (def.shape as () => Record<string, z.ZodTypeAny>)()
        : (def.shape as Record<string, z.ZodTypeAny> | undefined)
    const keys = isPlainObject(rawShape) ? Object.keys(rawShape).sort() : []
    const shape: Record<string, unknown> = {}
    if (isPlainObject(rawShape)) {
      for (const k of keys) {
        shape[k] = describeSchemaForDigest(rawShape[k] as z.ZodTypeAny, depth + 1)
      }
    }
    return {
      type: typeName,
      unknownKeys: typeof def.unknownKeys === 'string' ? def.unknownKeys : 'strip',
      keys,
      shape,
    }
  }
  if (typeName === 'ZodEffects' && def.schema) {
    const effectType = isPlainObject(def.effect) && typeof def.effect.type === 'string'
      ? def.effect.type
      : null
    return {
      type: typeName,
      effect: effectType,
      inner: describeSchemaForDigest(def.schema as z.ZodTypeAny, depth + 1),
    }
  }
  if (
    (typeName === 'ZodOptional' ||
      typeName === 'ZodNullable' ||
      typeName === 'ZodDefault' ||
      typeName === 'ZodReadonly' ||
      typeName === 'ZodCatch' ||
      typeName === 'ZodBranded') &&
    (def.innerType || def.type)
  ) {
    return {
      type: typeName,
      inner: describeSchemaForDigest((def.innerType ?? def.type) as z.ZodTypeAny, depth + 1),
    }
  }
  if (typeName === 'ZodPipeline' && def.in && def.out) {
    return {
      type: typeName,
      in: describeSchemaForDigest(def.in as z.ZodTypeAny, depth + 1),
      out: describeSchemaForDigest(def.out as z.ZodTypeAny, depth + 1),
    }
  }
  if (typeName === 'ZodEnum' && Array.isArray(def.values)) {
    return { type: typeName, values: [...def.values] }
  }
  if (typeName === 'ZodLiteral') {
    const val = def.value
    return {
      type: typeName,
      value:
        typeof val === 'bigint' || typeof val === 'symbol'
          ? String(val)
          : (val ?? null),
    }
  }
  if (typeName === 'ZodArray' && def.type) {
    return {
      type: typeName,
      element: describeSchemaForDigest(def.type as z.ZodTypeAny, depth + 1),
    }
  }
  if (
    (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') &&
    Array.isArray(def.options)
  ) {
    return {
      type: typeName,
      options: def.options.map((opt) => describeSchemaForDigest(opt as z.ZodTypeAny, depth + 1)),
    }
  }
  if (typeName === 'ZodIntersection' && def.left && def.right) {
    return {
      type: typeName,
      left: describeSchemaForDigest(def.left as z.ZodTypeAny, depth + 1),
      right: describeSchemaForDigest(def.right as z.ZodTypeAny, depth + 1),
    }
  }
  return { type: typeName }
}

export function defineTracking<TEvents extends Record<string, TrackingEventDefinition>>(
  spec: TrackingSpec<TEvents>,
): TrackingRegistry<TEvents> {
  const eventEntries = Object.entries(spec.events)
  if (eventEntries.length === 0) {
    throw new AisaasError('VALIDATION_ERROR', 'defineTracking requires at least one event')
  }

  for (const [name, def] of eventEntries) {
    if (!EVENT_NAME_PATTERN.test(name)) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Invalid tracking event name "${name}": must match ^[a-z][a-z0-9_]*$`,
      )
    }
    TrackingSourceSchema.parse(def.source)
    if (!Array.isArray(def.destinations) || def.destinations.length === 0) {
      throw new AisaasError(
        'VALIDATION_ERROR',
        `Tracking event "${name}" must specify at least one destination`,
      )
    }
    for (const dest of def.destinations) {
      TrackingDestinationSchema.parse(dest)
    }
  }

  const eventNames = Object.freeze(Object.keys(spec.events).sort())
  const passiveEvents = Object.freeze(eventNames.filter((name) => spec.events[name].passive))
  const activeEvents = Object.freeze(eventNames.filter((name) => !spec.events[name].passive))

  const validateEvent = (
    eventName: string,
    properties: unknown,
    origin?: 'client' | 'server',
  ): TrackingValidationResult => {
    if (!Object.prototype.hasOwnProperty.call(spec.events, eventName)) {
      return { ok: false, error: `Unregistered tracking event "${eventName}"` }
    }
    const def = spec.events[eventName]
    if (origin && def.source !== 'both' && def.source !== origin) {
      return {
        ok: false,
        error: `Tracking event "${eventName}" is restricted to "${def.source}" origin, got "${origin}"`,
      }
    }
    const declaredKeys = extractTopLevelSchemaKeys(def.properties)
    let inputForParse: unknown = properties ?? {}
    let extractedEnvelope: Record<string, string | boolean | number> | null = null

    if (isPlainObject(properties)) {
      if (declaredKeys !== null) {
        const sanitizedInput: Record<string, unknown> = {}
        for (const [key, val] of Object.entries(properties)) {
          if (!declaredKeys.has(key) && SYSTEM_ENVELOPE_KEY_SET.has(key)) {
            if (isValidSystemEnvelopePrimitive(val)) {
              if (!extractedEnvelope) extractedEnvelope = {}
              extractedEnvelope[key] = normalizeSystemEnvelopeValue(val)
            }
            continue
          }
          sanitizedInput[key] = val
        }
        inputForParse = sanitizedInput
      } else {
        for (const key of SYSTEM_ENVELOPE_PROP_KEYS) {
          if (
            Object.prototype.hasOwnProperty.call(properties, key) &&
            isValidSystemEnvelopePrimitive(properties[key])
          ) {
            if (!extractedEnvelope) extractedEnvelope = {}
            extractedEnvelope[key] = normalizeSystemEnvelopeValue(properties[key])
          }
        }
      }
    }

    const parsed = def.properties.safeParse(inputForParse)
    if (!parsed.success) {
      return {
        ok: false,
        error: `Invalid properties for "${eventName}": ${parsed.error.message}`,
      }
    }
    let data = parsed.data as Record<string, unknown>
    if (extractedEnvelope && isPlainObject(data)) {
      let merged: Record<string, unknown> | null = null
      for (const [key, val] of Object.entries(extractedEnvelope)) {
        if (!Object.prototype.hasOwnProperty.call(data, key)) {
          if (!merged) merged = { ...data }
          merged[key] = val
        }
      }
      if (merged) {
        data = merged
      }
    }
    return { ok: true, data }
  }

  const hasEntity = (entityId: string, version?: string): boolean => {
    const entities = spec.entities
    if (!entities) return true
    const items = entities.items
    if (!items) {
      return entities.registry !== undefined && entities.registry.trim().length > 0 ? false : true
    }
    if (!Object.prototype.hasOwnProperty.call(items, entityId)) return false
    const entry = items[entityId]
    if (!entry) return false
    if (version !== undefined) {
      return entry.version !== undefined && entry.version === version
    }
    return true
  }

  const registry: TrackingRegistry<TEvents> = Object.freeze({
    spec,
    eventNames,
    passiveEvents,
    activeEvents,
    validateEvent,
    hasEntity,
    compileArtifacts: () => compileTrackingArtifacts(registry),
  })

  return registry
}

export function compileTrackingArtifacts<
  TEvents extends Record<string, TrackingEventDefinition>,
>(registry: TrackingRegistry<TEvents>): CompiledTrackingArtifacts {
  const { spec, eventNames, passiveEvents, activeEvents } = registry

  const frozenEventNames = Object.freeze([...eventNames])
  const frozenPassiveEvents = Object.freeze([...passiveEvents])
  const frozenActiveEvents = Object.freeze([...activeEvents])

  const clientAllowedEvents = Object.freeze(
    frozenEventNames.filter((name) => {
      const src = spec.events[name].source
      return src === 'client' || src === 'both'
    }),
  )

  const serverAllowedEvents = Object.freeze(
    frozenEventNames.filter((name) => {
      const src = spec.events[name].source
      return src === 'server' || src === 'both'
    }),
  )

  const ga4Events = Object.freeze(
    frozenEventNames.filter((name) => spec.events[name].destinations.includes('ga4')),
  )
  const entityIds = Object.freeze(
    spec.entities?.items ? Object.keys(spec.entities.items).sort() : [],
  )

  const digestPayload = {
    entities: {
      registry: spec.entities?.registry ?? null,
      items: spec.entities?.items ?? null,
    },
    events: frozenEventNames.map((name) => {
      const def = spec.events[name]
      return {
        name,
        source: def.source,
        passive: def.passive,
        destinations: [...new Set(def.destinations)].sort(),
        schema: describeSchemaForDigest(def.properties),
      }
    }),
  }

  const digest = sha256Hex(canonicalJson(digestPayload))

  const clientValidator: CompiledClientValidator = Object.freeze({
    allowedEvents: clientAllowedEvents,
    validate(eventName: string, properties: unknown): TrackingValidationResult {
      return registry.validateEvent(eventName, properties, 'client')
    },
  })

  const serverWhitelist: CompiledServerWhitelist = Object.freeze({
    allowedEvents: frozenEventNames,
    clientAllowedEvents,
    serverAllowedEvents,
    entityIds,
    hasEvent(eventName: string): boolean {
      return Object.prototype.hasOwnProperty.call(spec.events, eventName)
    },
    hasEntity(entityId: string, version?: string): boolean {
      return registry.hasEntity(entityId, version)
    },
    validate(
      eventName: string,
      properties: unknown,
      origin?: 'client' | 'server',
    ): TrackingValidationResult {
      return registry.validateEvent(eventName, properties, origin)
    },
  })

  return Object.freeze({
    clientValidator,
    serverWhitelist,
    dashboardPassiveEvents: frozenPassiveEvents,
    dashboardActiveEvents: frozenActiveEvents,
    ga4Events,
    digest,
  })
}
