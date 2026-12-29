import type { CommandSpec } from '@aisaaskit/contracts'

export const ML_COMMAND_SPECS: readonly CommandSpec[] = [
  {
    "id": "ml.dataset.export",
    "path": [
      "ml",
      "dataset",
      "export"
    ],
    "summary": "Export production flywheel traces (low-confidence escalations, L2 distillations, guardrail DPO pairs) through privacy compliance gate and PII redaction.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "from": {
          "type": "string",
          "enum": [
            "prod-traces"
          ]
        },
        "since": {
          "type": "string",
          "description": "Lookback window, e.g. 30d"
        },
        "redact-pii": {
          "type": "boolean",
          "default": true,
          "description": "Mandatory PII redaction (always true; passing false is rejected by privacy gate)"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "out": {
          "type": "string",
          "description": "Write full exported dataset JSON to this path and return concise summary to stdout"
        },
        "traces": {
          "type": "string",
          "description": "Path to production traces JSON array or { traces, policy } object (required)"
        },
        "policy": {
          "type": "string",
          "description": "Path to site privacy policy JSON (required unless embedded in --traces or --project is provided)"
        },
        "confidence-threshold": {
          "type": "number"
        },
        "training-opt-in": {
          "type": "boolean"
        }
      },
      "required": [
        "from",
        "traces"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "kept": {
          "type": "integer"
        },
        "exportedCount": {
          "type": "integer"
        },
        "dpoPairs": {
          "type": "integer"
        },
        "dpoPairCount": {
          "type": "integer"
        },
        "droppedByReason": {
          "type": "object"
        },
        "droppedCounts": {
          "type": "object"
        },
        "totalPiiRedactions": {
          "type": "integer"
        },
        "redactionCount": {
          "type": "integer"
        },
        "outputPath": {
          "type": [
            "string",
            "null"
          ]
        },
        "datasetDigest": {
          "type": "string"
        }
      },
      "required": [
        "kept",
        "dpoPairs",
        "droppedByReason",
        "totalPiiRedactions"
      ]
    },
    "effects": {
      "local": "write",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "medium",
    "permissions": [
      "traces.read",
      "workspace.write"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Collecting production long-tail samples for 3-5B SFT/DPO/GRPO training",
      "Harvesting guardrail reflexion rejections as DPO preference pairs"
    ],
    "avoidWhen": [
      "Site privacyConsent.trainingOptIn is false",
      "Exporting unredacted PII or children's pages"
    ],
    "examples": [
      "aisaaskit ml dataset export --from prod-traces --traces data/traces.json --policy data/policy.json --since 30d --redact-pii --out data/exported.json --json",
      "aisaaskit ml dataset export --from prod-traces --traces data/traces.json --project my-app --training-opt-in --redact-pii --out data/exported.json --json"
    ]
  },
  {
    "id": "ml.dataset.synth",
    "path": [
      "ml",
      "dataset",
      "synth"
    ],
    "summary": "Generate synthetic domain training samples with deterministic ground-truth labels and normalized [0..1000] bbox_norm.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "generator": {
          "type": "string"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "count": {
          "type": "integer",
          "minimum": 1
        },
        "seed": {
          "type": "integer"
        },
        "spec": {
          "type": "string",
          "description": "Path to domain-rules spec (.yaml or .json) for rules, surfaces, and citations"
        },
        "out": {
          "type": "string",
          "description": "Write full generated dataset JSON/JSONL to this path and return concise summary to stdout"
        }
      },
      "required": [
        "generator",
        "count"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "generated": {
          "type": "integer"
        },
        "outputPath": {
          "type": "string"
        },
        "datasetDigest": {
          "type": "string"
        }
      },
      "required": [
        "generated",
        "datasetDigest"
      ]
    },
    "effects": {
      "local": "write",
      "remote": "none"
    },
    "auth": "none",
    "risk": "low",
    "permissions": [
      "workspace.write"
    ],
    "confirmation": "none",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Synthesizing packaging artwork or compliance label samples with exact bbox_norm"
    ],
    "avoidWhen": [
      "Replacing real production long-tail traces entirely without golden validation"
    ],
    "examples": [
      "aisaaskit ml dataset synth --generator scripts/synth-labels.py --count 5000 --json"
    ]
  },
  {
    "id": "ml.dataset.curate",
    "path": [
      "ml",
      "dataset",
      "curate"
    ],
    "summary": "Deduplicate samples by content hash, verify labels against unified domain spec, audit class balance, and split train/val/frozen_golden with zero overlap leakage.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dedup": {
          "type": "boolean",
          "default": true
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "verify-spec": {
          "type": "boolean",
          "default": true
        },
        "split": {
          "type": "string",
          "enum": [
            "golden",
            "all"
          ],
          "default": "golden"
        },
        "spec": {
          "type": "string",
          "description": "Path to domain-rules spec (.yaml or .json) (required)"
        },
        "input": {
          "type": "string",
          "description": "Path to records JSON/JSONL from synth or export (required unless --in is provided)"
        },
        "in": {
          "type": "string",
          "description": "Alias for --input (path to records JSON/JSONL from synth or export)"
        },
        "out": {
          "type": "string",
          "description": "Write full curated splits JSON to this path and return concise summary to stdout"
        },
        "train-ratio": {
          "type": "number"
        },
        "val-ratio": {
          "type": "number"
        },
        "golden-ratio": {
          "type": "number"
        },
        "max-imbalance-ratio": {
          "type": "number"
        },
        "reject-forbidden-in-outputs": {
          "type": "boolean"
        }
      },
      "required": [
        "spec"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "trainCount": {
          "type": "integer"
        },
        "valCount": {
          "type": "integer"
        },
        "goldenCount": {
          "type": "integer"
        },
        "duplicatesRemoved": {
          "type": "integer"
        },
        "leakageCheckPassed": {
          "type": "boolean"
        }
      },
      "required": [
        "trainCount",
        "valCount",
        "goldenCount",
        "leakageCheckPassed"
      ]
    },
    "effects": {
      "local": "write",
      "remote": "none"
    },
    "auth": "none",
    "risk": "low",
    "permissions": [
      "workspace.write"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Preparing clean deduplicated train/val/frozen_golden splits before model training"
    ],
    "avoidWhen": [
      "Modifying an already-frozen golden evaluation set without versioning"
    ],
    "examples": [
      "aisaaskit ml dataset curate --input data/exported.json --spec spec/domain-rules.yaml --dedup --verify-spec --split golden --out data/curated.json --json",
      "aisaaskit ml dataset curate --in data/synth.jsonl --spec spec/domain-rules.yaml --out data/curated.json --json"
    ]
  },
  {
    "id": "ml.dataset.audit",
    "path": [
      "ml",
      "dataset",
      "audit"
    ],
    "summary": "Audit a curated split dataset or raw exported dataset for train/val/golden leakage, residual PII, unknown citation codes, empty outputs, and class imbalance.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dataset": {
          "type": "string",
          "description": "Path to curated split dataset JSON ({ train, val, frozen_golden }) or raw exported dataset JSON/JSONL ({ records: [...] } or array) (required)"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "spec": {
          "type": "string",
          "description": "Path to domain-rules spec (.yaml or .json) (required)"
        }
      },
      "required": [
        "dataset",
        "spec"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "passed": {
          "type": "boolean"
        },
        "datasetFormat": {
          "type": "string",
          "enum": [
            "curated",
            "raw"
          ]
        },
        "splitLeakageChecked": {
          "type": "boolean"
        },
        "recordCount": {
          "type": "integer"
        },
        "leakageViolations": {
          "type": "integer"
        },
        "residualPiiCount": {
          "type": "integer"
        },
        "invalidCitationCount": {
          "type": "integer"
        },
        "emptyOutputCount": {
          "type": "integer"
        },
        "imbalanceWarnings": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "passed",
        "leakageViolations",
        "residualPiiCount"
      ]
    },
    "effects": {
      "local": "read",
      "remote": "none"
    },
    "auth": "none",
    "risk": "low",
    "permissions": [
      "workspace.read"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": false,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Verifying privacy compliance and split isolation before launching GPU training"
    ],
    "avoidWhen": [],
    "examples": [
      "aisaaskit ml dataset audit --dataset data/curated.json --spec spec/domain-rules.yaml --json",
      "aisaaskit ml dataset audit --dataset data/exported.json --spec spec/domain-rules.yaml --json"
    ]
  },
  {
    "id": "ml.model.sync-spec",
    "path": [
      "ml",
      "model",
      "sync-spec"
    ],
    "summary": "Compile language-agnostic domain-rules spec into deterministic TypeScript runtime and Python verifier rule bundles and verify cross-language parity.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "spec": {
          "type": "string",
          "description": "Path to spec/domain-rules.yaml or .json"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "out-dir": {
          "type": "string",
          "default": "generated"
        },
        "verify-parity": {
          "type": "boolean",
          "default": true
        },
        "parity-cases": {
          "type": "string",
          "description": "Path to custom JSON array of ParityTestCase inputs for TS <-> Python parity verification"
        }
      },
      "required": [
        "spec"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "specDigest": {
          "type": "string"
        },
        "tsPath": {
          "type": "string"
        },
        "pyPath": {
          "type": "string"
        },
        "parityPassed": {
          "type": "boolean"
        }
      },
      "required": [
        "specDigest",
        "tsPath",
        "pyPath"
      ]
    },
    "effects": {
      "local": "write",
      "remote": "none"
    },
    "auth": "none",
    "risk": "low",
    "permissions": [
      "workspace.write"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "After updating domain rules, citations, exemptions, or output schema",
      "In CI to detect TS <-> Python rule engine drift"
    ],
    "avoidWhen": [
      "Hand-editing generated/rules.ts or generated/rules.py directly"
    ],
    "examples": [
      "aisaaskit ml model sync-spec --spec spec/domain-rules.yaml --json"
    ]
  },
  {
    "id": "ml.model.train",
    "path": [
      "ml",
      "model",
      "train"
    ],
    "summary": "Plan and submit SFT/DPO/GRPO training job for a 3-5B vertical LoRA model with A4 human approval enforcement when estimated GPU cost exceeds budget.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "stage": {
          "type": "string",
          "enum": [
            "sft",
            "dpo",
            "grpo"
          ]
        },
        "base": {
          "type": "string"
        },
        "base-model": {
          "type": "string",
          "description": "Alias for --base"
        },
        "config": {
          "type": "string",
          "description": "Path to training config JSON/YAML (may include estimatedGpuHours, gpuHourlyRateUsd, budgetCapUsd)"
        },
        "provider": {
          "type": "string",
          "enum": [
            "local",
            "together",
            "modal"
          ],
          "default": "local"
        },
        "submit": {
          "type": "boolean",
          "default": false
        },
        "training-file": {
          "type": "string"
        },
        "validation-file": {
          "type": "string",
          "description": "Optional remote provider validation file ID"
        },
        "dataset": {
          "type": "string"
        },
        "dataset-digest": {
          "type": "string",
          "description": "Explicit SHA-256 dataset digest override"
        },
        "spec": {
          "type": "string"
        },
        "lora": {
          "type": "boolean",
          "default": true,
          "description": "Enable LoRA fine-tuning on remote provider"
        },
        "n-epochs": {
          "type": "integer",
          "minimum": 1,
          "description": "Number of training epochs"
        },
        "learning-rate": {
          "type": "number",
          "description": "Optimizer learning rate"
        },
        "suffix": {
          "type": "string",
          "description": "Optional model checkpoint suffix"
        },
        "autonomy-level": {
          "type": "string",
          "enum": [
            "A1",
            "A2",
            "A3",
            "A4"
          ],
          "description": "Project autonomy level (A4 human approval still required when over budget)"
        },
        "human-approval": {
          "type": "string",
          "description": "Path to signed A4 human approval JSON for over-budget GPU training"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target environment (required for remote write command)"
        },
        "estimated-gpu-hours": {
          "type": "number",
          "description": "Estimated GPU hours (required for local planning unless set in --config)"
        },
        "gpu-hourly-rate-usd": {
          "type": "number",
          "description": "GPU hourly rate in USD (required for local planning unless set in --config)"
        },
        "budget-cap-usd": {
          "type": "number",
          "description": "Maximum GPU budget cap in USD before triggering A4 human approval (required for local planning unless set in --config)"
        },
        "ticket-id": {
          "type": "string"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        }
      },
      "required": [
        "stage",
        "base",
        "config",
        "env"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "jobId": {
          "type": "string"
        },
        "estimatedCostUsd": {
          "type": "number"
        },
        "requiresHumanApproval": {
          "type": "boolean"
        },
        "a4Action": {
          "type": "string"
        }
      },
      "required": [
        "estimatedCostUsd",
        "requiresHumanApproval"
      ]
    },
    "effects": {
      "local": "read",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "high",
    "permissions": [
      "ml.train",
      "costs.write"
    ],
    "confirmation": "required",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Training or post-training a 3-5B vertical model on curated dataset splits"
    ],
    "avoidWhen": [
      "Estimated GPU cost exceeds budget without A4 human approval"
    ],
    "examples": [
      "aisaaskit ml model train --stage sft --base qwen3.5-4b --config train_configs/sft.json --env sandbox --estimated-gpu-hours 2 --gpu-hourly-rate-usd 1.5 --budget-cap-usd 10 --json"
    ]
  },
  {
    "id": "ml.model.status",
    "path": [
      "ml",
      "model",
      "status"
    ],
    "summary": "Inspect or cancel an asynchronous GPU training or quantization job on Together AI or Modal and retrieve resulting checkpoint/artifact metadata.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "job": {
          "type": "string",
          "description": "Remote training or quantization job ID returned by `ml model train --submit` or `ml model quantize --submit` (required)"
        },
        "provider": {
          "type": "string",
          "enum": [
            "together",
            "modal"
          ],
          "description": "Remote GPU provider (auto-detected from job ID prefix or configured provider when omitted)"
        },
        "cancel": {
          "type": "boolean",
          "default": false,
          "description": "Request remote cancellation of an in-flight GPU job"
        },
        "wait": {
          "type": "boolean",
          "default": false,
          "description": "Poll until the remote GPU job reaches a terminal state (completed, failed, or cancelled)"
        },
        "poll-interval-ms": {
          "type": "integer",
          "minimum": 100,
          "default": 5000,
          "description": "Polling interval in milliseconds when --wait is enabled (default 5000)"
        },
        "timeout-seconds": {
          "type": "integer",
          "minimum": 5,
          "default": 900,
          "description": "Maximum seconds to wait when --wait is enabled (default 900)"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target environment for provider config resolution"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        }
      },
      "required": [
        "job"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "jobId": {
          "type": "string"
        },
        "provider": {
          "type": "string"
        },
        "status": {
          "type": "string"
        },
        "cancelled": {
          "type": "boolean"
        },
        "checkpointUri": {
          "type": [
            "string",
            "null"
          ]
        },
        "fineTunedModel": {
          "type": [
            "string",
            "null"
          ]
        },
        "artifactTag": {
          "type": [
            "string",
            "null"
          ]
        },
        "artifactUri": {
          "type": [
            "string",
            "null"
          ]
        },
        "stubRunner": {
          "type": [
            "boolean",
            "null"
          ]
        },
        "metrics": {
          "type": [
            "object",
            "null"
          ]
        },
        "error": {
          "type": [
            "string",
            "null"
          ]
        }
      },
      "required": [
        "jobId",
        "provider",
        "status"
      ]
    },
    "effects": {
      "local": "none",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "ml.train"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Polling status of an asynchronous SFT/DPO/GRPO training or quantization job submitted to Together AI or Modal",
      "Retrieving the resulting fine-tuned model ID or checkpoint URI before running `ml model eval`",
      "Cancelling a stuck or superseded remote GPU job with `--cancel`"
    ],
    "avoidWhen": [],
    "examples": [
      "aisaaskit ml model status --job ft-abc123 --provider together --json",
      "aisaaskit ml model status --job modal-train-grpo-1234567890 --provider modal --json",
      "aisaaskit ml model status --job modal-train-grpo-1234567890 --provider modal --cancel --json"
    ]
  },
  {
    "id": "ml.model.list",
    "path": [
      "ml",
      "model",
      "list"
    ],
    "summary": "List available fine-tuned models, checkpoints, and LoRA adapters across configured GPU/edge providers (modal, together, cf-workers-ai).",
    "inputSchema": {
      "type": "object",
      "properties": {
        "provider": {
          "type": "string",
          "enum": [
            "modal",
            "together",
            "cf-workers-ai"
          ],
          "description": "Optional provider filter (queries all configured providers when omitted)"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target environment for provider config resolution"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "total": {
          "type": "integer"
        },
        "models": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "errors": {
          "type": "array",
          "items": {
            "type": "object"
          }
        }
      },
      "required": [
        "total",
        "models"
      ]
    },
    "effects": {
      "local": "none",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "ml.eval"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": false,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Discovering trained checkpoints, merged artifacts, and edge LoRA adapters available on Modal, Together AI, or Cloudflare Workers AI"
    ],
    "avoidWhen": [],
    "examples": [
      "aisaaskit ml model list --json",
      "aisaaskit ml model list --provider modal --json"
    ]
  },
  {
    "id": "ml.model.test",
    "path": [
      "ml",
      "model",
      "test"
    ],
    "summary": "Send a live inference test prompt to a trained LoRA checkpoint or base model on Modal, Together AI, or Cloudflare Workers AI and verify output latency, tokens, and optional strict JSON format.",
    "inputSchema": {
      "type": "object",
      "required": [
        "model",
        "prompt"
      ],
      "properties": {
        "model": {
          "type": "string",
          "description": "Checkpoint ID or model identifier to test (e.g. modal-train-sft-6640cb2c12 or qwen2.5-3b-instruct)"
        },
        "prompt": {
          "type": "string",
          "description": "User prompt text to send for live inference testing"
        },
        "system": {
          "type": "string",
          "description": "Optional system prompt"
        },
        "provider": {
          "type": "string",
          "enum": [
            "modal",
            "together",
            "cf-workers-ai"
          ],
          "description": "Inference provider (auto-detected from model ID or configured provider when omitted)"
        },
        "max-tokens": {
          "type": "integer",
          "minimum": 1,
          "default": 256,
          "description": "Maximum completion tokens to generate (default 256)"
        },
        "temperature": {
          "type": "number",
          "default": 0,
          "description": "Sampling temperature (default 0 for deterministic smoke checks)"
        },
        "expect-json": {
          "type": "boolean",
          "default": false,
          "description": "Fail with GATE_FAILED if the model output is not valid JSON"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target environment for provider config resolution"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "provider": {
          "type": "string"
        },
        "model": {
          "type": "string"
        },
        "latencyMs": {
          "type": "number"
        },
        "content": {
          "type": "string"
        },
        "jsonValid": {
          "type": [
            "boolean",
            "null"
          ]
        },
        "usage": {
          "type": "object"
        }
      },
      "required": [
        "provider",
        "model",
        "latencyMs",
        "content"
      ]
    },
    "effects": {
      "local": "none",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "ml.eval"
    ],
    "confirmation": "none",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Smoke-testing a newly trained LoRA checkpoint immediately after `ml model status --wait` completes",
      "Validating JSON compliance output before registering a model in AISaaS Console"
    ],
    "avoidWhen": [
      "Running full frozen golden suite evaluation (use `aisaaskit ml model eval`)"
    ],
    "examples": [
      "aisaaskit ml model test --model modal-train-sft-6640cb2c12 --prompt \"Audit: Our tea cures flu.\" --expect-json --json",
      "aisaaskit ml model test --model qwen2.5-3b-instruct --provider modal --prompt \"Say ok\" --json"
    ]
  },
  {
    "id": "ml.model.eval",
    "path": [
      "ml",
      "model",
      "eval"
    ],
    "summary": "Evaluate candidate checkpoint on frozen golden suite using deterministic multi-dimensional verifier (format, claim F1, bbox IoU, citation accuracy, forbidden-term penalty) plus latency and cost vs baseline.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "candidate": {
          "type": "string",
          "description": "Candidate checkpoint identifier (required)"
        },
        "suite": {
          "type": "string",
          "default": "golden",
          "description": "Evaluation suite name (required)"
        },
        "spec": {
          "type": "string",
          "description": "Path to domain-rules spec (.yaml or .json) used by deterministic verifier (required)"
        },
        "baseline": {
          "type": "string"
        },
        "predictions": {
          "type": "string",
          "description": "Path to predictions JSON array or { predictions, baseline, thresholds } object (required)"
        },
        "thresholds": {
          "type": "string"
        },
        "report": {
          "type": "boolean",
          "description": "Report eval + ML snapshot to Dashboard (needs --project and --url/--token or AISAAS_CONTROL_URL/AISAAS_API_TOKEN)"
        },
        "url": {
          "type": "string",
          "description": "Control Plane / Dashboard base URL override"
        },
        "token": {
          "type": "string",
          "description": "Control Plane API bearer token override"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "env": {
          "type": "string"
        },
        "run-id": {
          "type": "string"
        },
        "baseline-ref": {
          "type": "string",
          "description": "Baseline reference tag reported to Console evaluations"
        },
        "scoring-version": {
          "type": "string",
          "description": "Explicit scoring algorithm version tag for baseline comparability checks"
        },
        "tested-variable": {
          "type": "string",
          "description": "Single variable under test for controlled A/B comparison disclosure"
        },
        "run-config": {
          "type": "string",
          "description": "Path to run configuration JSON used for baseline diff comparability"
        },
        "canary-ids": {
          "type": "string",
          "description": "Comma-separated canary case IDs to track in evaluation report"
        }
      },
      "required": [
        "candidate",
        "suite",
        "spec",
        "predictions"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "verdict": {
          "type": "string",
          "enum": [
            "passed",
            "failed",
            "inconclusive"
          ]
        },
        "meanScore": {
          "type": "number"
        },
        "formatValidityRate": {
          "type": "number"
        },
        "meanClaimF1": {
          "type": "number"
        },
        "meanBboxIoU": {
          "type": "number"
        },
        "meanCitationAccuracy": {
          "type": "number"
        },
        "regressionReasons": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      },
      "required": [
        "verdict",
        "meanScore"
      ]
    },
    "effects": {
      "local": "read",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "ml.eval"
    ],
    "confirmation": "none",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Validating a trained or quantized checkpoint before canary deployment"
    ],
    "avoidWhen": [
      "Evaluating on training split instead of frozen golden suite"
    ],
    "examples": [
      "aisaaskit ml model eval --candidate ckpt-042 --suite golden --spec spec/domain-rules.yaml --predictions data/predictions.json --json"
    ]
  },
  {
    "id": "ml.model.quantize",
    "path": [
      "ml",
      "model",
      "quantize"
    ],
    "summary": "Quantize a vetted 3-5B LoRA checkpoint (FP8/AWQ/GGUF-Q4/INT8) for low-latency serving.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "candidate": {
          "type": "string"
        },
        "eval-verdict": {
          "type": "string",
          "enum": [
            "passed",
            "failed",
            "inconclusive",
            "not_applicable"
          ],
          "description": "Golden evaluation verdict required before quantizing"
        },
        "eval-report": {
          "type": "string",
          "description": "Path to golden evaluation report JSON containing a verdict field"
        },
        "format": {
          "type": "string",
          "enum": [
            "fp8",
            "awq",
            "gguf-q4",
            "int8"
          ]
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "target-runtime": {
          "type": "string",
          "enum": [
            "modal-vllm",
            "sglang",
            "ollama"
          ]
        },
        "base-param-billions": {
          "type": "number",
          "description": "Base model parameter count in billions for VRAM estimation (default 4)"
        },
        "provider": {
          "type": "string",
          "enum": [
            "local",
            "modal"
          ],
          "default": "local"
        },
        "submit": {
          "type": "boolean",
          "default": false
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ]
        }
      },
      "required": [
        "candidate",
        "format"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "artifactTag": {
          "type": "string"
        },
        "estimatedVramGb": {
          "type": "number"
        },
        "compressionRatio": {
          "type": "number"
        }
      },
      "required": [
        "artifactTag",
        "estimatedVramGb"
      ]
    },
    "effects": {
      "local": "write",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "medium",
    "permissions": [
      "ml.quantize"
    ],
    "confirmation": "none",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Compressing a passing checkpoint to FP8 for Modal L4 Multi-LoRA serving"
    ],
    "avoidWhen": [
      "Quantizing a checkpoint that failed golden evaluation"
    ],
    "examples": [
      "aisaaskit ml model quantize --candidate ckpt-042 --format fp8 --json"
    ]
  },
  {
    "id": "ml.model.deploy",
    "path": [
      "ml",
      "model",
      "deploy"
    ],
    "summary": "Deploy a quantized candidate checkpoint to canary traffic while acquiring the global single-canary-per-site mutex lock.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "candidate": {
          "type": "string"
        },
        "base-model": {
          "type": "string",
          "description": "Optional base model identifier for edge/LoRA serving"
        },
        "eval-verdict": {
          "type": "string",
          "enum": [
            "passed",
            "failed",
            "inconclusive",
            "not_applicable"
          ],
          "description": "Golden evaluation verdict required before canary deployment"
        },
        "eval-report": {
          "type": "string",
          "description": "Path to golden evaluation report JSON containing a verdict field"
        },
        "target": {
          "type": "string",
          "enum": [
            "modal-vllm",
            "together",
            "sglang",
            "cf-workers-ai"
          ]
        },
        "provider": {
          "type": "string",
          "enum": [
            "local",
            "modal",
            "together",
            "cf-workers-ai"
          ]
        },
        "submit": {
          "type": "boolean",
          "default": false
        },
        "url": {
          "type": "string",
          "description": "Control Plane / Dashboard base URL override"
        },
        "token": {
          "type": "string",
          "description": "Control Plane API bearer token override"
        },
        "use-cloud-lock": {
          "type": "boolean"
        },
        "register-console": {
          "type": "boolean",
          "default": false,
          "description": "Also upsert the deployed candidate model into AISaaS Console modal-ml AI gateway catalog"
        },
        "gateway-url": {
          "type": "string",
          "description": "Optional ML gateway base URL override for Console modal-ml registration (or set AISAAS_ML_GATEWAY_URL)"
        },
        "canary": {
          "type": "number",
          "minimum": 1,
          "maximum": 50
        },
        "holder-runner-id": {
          "type": "string",
          "description": "Runner identifier acquiring the canary_mutex lock"
        },
        "holder-agent-id": {
          "type": "string",
          "description": "Agent identifier acquiring the canary_mutex lock"
        },
        "ticket-id": {
          "type": "string",
          "description": "Optional work-order ticket ID bound to the canary lock"
        },
        "ttl-seconds": {
          "type": "integer",
          "minimum": 30,
          "description": "TTL in seconds for the canary_mutex lock lease"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ]
        }
      },
      "required": [
        "candidate",
        "target",
        "canary"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "deploymentId": {
          "type": "string"
        },
        "canaryPct": {
          "type": "number"
        },
        "lockLeaseId": {
          "type": "string"
        },
        "fencingToken": {
          "type": "integer"
        }
      },
      "required": [
        "canaryPct"
      ]
    },
    "effects": {
      "local": "none",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "high",
    "permissions": [
      "ml.deploy",
      "locks.acquire"
    ],
    "confirmation": "production",
    "mayIncurCost": true,
    "supports": {
      "dryRun": true,
      "async": true,
      "resume": true
    },
    "outputMode": "json",
    "useWhen": [
      "Starting a controlled canary rollout after passing golden evaluation"
    ],
    "avoidWhen": [
      "Another canary (SDK, growth experiment, skill, or ML) holds canary_mutex for the site"
    ],
    "examples": [
      "aisaaskit ml model deploy --candidate ckpt-042-fp8 --target modal-vllm --canary 10 --json"
    ]
  },
  {
    "id": "ml.model.route",
    "path": [
      "ml",
      "model",
      "route"
    ],
    "summary": "Inspect 4-tier routing status, promote a canary candidate to 100% production traffic (A4 human approval required), or rollback to baseline.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string",
          "enum": [
            "status",
            "promote",
            "rollback"
          ]
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ]
        },
        "candidate": {
          "type": "string"
        },
        "base-model": {
          "type": "string",
          "description": "Optional base model identifier for edge/LoRA serving"
        },
        "baseline-model-id": {
          "type": "string",
          "description": "Baseline model ID used for rollback or L2 teacher simulation"
        },
        "vlm-model": {
          "type": "string",
          "description": "L1.5 VLM model identifier for 4-tier routing simulation"
        },
        "eval-verdict": {
          "type": "string",
          "enum": [
            "passed",
            "failed",
            "inconclusive",
            "not_applicable"
          ],
          "description": "Golden evaluation verdict required for full 100% promotion"
        },
        "eval-report": {
          "type": "string",
          "description": "Path to golden evaluation report JSON containing a verdict field"
        },
        "autonomy-level": {
          "type": "string",
          "enum": [
            "A1",
            "A2",
            "A3",
            "A4"
          ],
          "description": "Project autonomy level (A4 human approval still required for 100% promote)"
        },
        "human-approval": {
          "type": "string",
          "description": "Path to signed A4 human approval JSON for 100% production promotion"
        },
        "active-canary-lease-id": {
          "type": "string",
          "description": "Active canary_mutex lease ID to release upon promote or rollback"
        },
        "provider": {
          "type": "string",
          "enum": [
            "local",
            "modal",
            "together",
            "cf-workers-ai"
          ]
        },
        "target": {
          "type": "string",
          "enum": [
            "modal-vllm",
            "together",
            "sglang",
            "cf-workers-ai"
          ]
        },
        "submit": {
          "type": "boolean",
          "default": false
        },
        "live": {
          "type": "boolean",
          "default": false
        },
        "spec": {
          "type": "string"
        },
        "requests": {
          "type": "string"
        },
        "url": {
          "type": "string",
          "description": "Control Plane / Dashboard base URL override"
        },
        "token": {
          "type": "string",
          "description": "Control Plane API bearer token override"
        },
        "use-cloud-lock": {
          "type": "boolean"
        },
        "register-console": {
          "type": "boolean",
          "default": false,
          "description": "Also upsert the promoted candidate model into AISaaS Console modal-ml AI gateway catalog"
        },
        "gateway-url": {
          "type": "string",
          "description": "Optional ML gateway base URL override for Console modal-ml registration (or set AISAAS_ML_GATEWAY_URL)"
        }
      },
      "required": [
        "action",
        "env"
      ]
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "action": {
          "type": "string"
        },
        "activeCandidate": {
          "type": "string"
        },
        "trafficPct": {
          "type": "number"
        },
        "requiresHumanApproval": {
          "type": "boolean"
        }
      },
      "required": [
        "action",
        "trafficPct"
      ]
    },
    "effects": {
      "local": "none",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "high",
    "permissions": [
      "ml.route",
      "locks.release"
    ],
    "confirmation": "production",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Checking active 4-tier routing weights and cost savings",
      "Promoting a verified canary to 100% traffic with A4 human approval",
      "Rolling back a regressing canary immediately"
    ],
    "avoidWhen": [
      "Promoting to 100% production traffic without A4 human approval"
    ],
    "examples": [
      "aisaaskit ml model route --action status --env production --json",
      "aisaaskit ml model route --action promote --env production --candidate ckpt-042-fp8 --json",
      "aisaaskit ml model route --action rollback --env production --json"
    ]
  },
  {
    "id": "ml.provider.status",
    "path": [
      "ml",
      "provider",
      "status"
    ],
    "summary": "Inspect online GPU & edge ML provider readiness (together, modal, cf-workers-ai, dashboard-locks) without exposing secrets, and optionally probe live HTTP reachability.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "probe": {
          "type": "boolean",
          "default": false,
          "description": "Ping configured providers and report live HTTP reachability and latency"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "providers": {
          "type": "object"
        },
        "recommended": {
          "type": "object"
        },
        "probed": {
          "type": "boolean"
        }
      },
      "required": [
        "providers",
        "recommended"
      ]
    },
    "effects": {
      "local": "read",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": false,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Checking whether Together AI, Modal, Cloudflare Workers AI, and Dashboard Canary Mutex credentials are configured",
      "Verifying live HTTP connectivity and latency to configured GPU providers with --probe"
    ],
    "avoidWhen": [],
    "examples": [
      "aisaaskit ml provider status --json",
      "aisaaskit ml provider status --probe --json"
    ]
  },
  {
    "id": "ml.provider.deploy",
    "path": [
      "ml",
      "provider",
      "deploy"
    ],
    "summary": "Deploy or update the bundled Modal serverless GPU ML gateway (auth secret + multi-GPU LoRA training/merge/inference worker) and optionally sync credentials & gateway to AISaaS Console.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "provider": {
          "type": "string",
          "enum": [
            "modal"
          ],
          "default": "modal",
          "description": "GPU provider runtime to deploy (default: modal)"
        },
        "gpu": {
          "type": "string",
          "default": "L4,A10G,L40S,T4",
          "description": "Modal GPU tier or comma-separated fallback list (default: L4,A10G,L40S,T4)"
        },
        "sync-console": {
          "type": "boolean",
          "default": false,
          "description": "Also store modal_ml_api_key in Console Vault and upsert modal-ml gateway in Console AI catalog"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target Console environment when --sync-console is enabled"
        },
        "url": {
          "type": "string",
          "description": "Optional Console base URL override for --sync-console"
        },
        "token": {
          "type": "string",
          "description": "Optional Console bearer token override for --sync-console"
        },
        "project": {
          "type": "string",
          "description": "Target project ID"
        },
        "dir": {
          "type": "string",
          "description": "Working project directory"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "provider": {
          "type": "string"
        },
        "workerPath": {
          "type": "string"
        },
        "gpuSpec": {
          "type": "string"
        },
        "deployed": {
          "type": "boolean"
        },
        "endpointUrl": {
          "type": [
            "string",
            "null"
          ]
        },
        "consoleSynced": {
          "type": "boolean"
        }
      },
      "required": [
        "provider",
        "gpuSpec",
        "deployed"
      ]
    },
    "effects": {
      "local": "read",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "medium",
    "permissions": [
      "ml.deploy"
    ],
    "confirmation": "none",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Deploying or upgrading the bundled Modal GPU LoRA training and inference gateway without hand-crafting modal secret/deploy commands"
    ],
    "avoidWhen": [],
    "examples": [
      "aisaaskit ml provider deploy --provider modal --dry-run --json",
      "aisaaskit ml provider deploy --provider modal --gpu L4,A10G,L40S,T4 --sync-console --env production --json"
    ]
  }
]
