/**
 * Canonical default model identifiers for the built-in `ml` service.
 * Keeps CLI schemas, 4-tier routing fallbacks, and Modal gateway defaults aligned.
 */
export const DEFAULT_ML_TEXT_BASE_MODEL = 'qwen3.5-4b' as const
export const DEFAULT_ML_TEXT_LORA_MODEL = 'qwen3.5-4b-lora' as const
export const DEFAULT_ML_VLM_BASE_MODEL = 'qwen3.5-vl-4b' as const
export const DEFAULT_ML_VLM_LORA_MODEL = 'qwen3.5-vl-4b-lora' as const
export const DEFAULT_ML_CF_BASE_MODEL = '@cf/qwen/qwen2.5-3b-instruct' as const
export const DEFAULT_ML_L2_TEACHER_MODEL = 'teacher-l2' as const
