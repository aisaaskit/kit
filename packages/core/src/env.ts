import { z } from 'zod'

export const TargetEnvSchema = z.enum(['local', 'sandbox', 'production'])
export type TargetEnv = z.infer<typeof TargetEnvSchema>
