import type { CommandSpec } from '@aisaaskit/contracts'

export const GAME_COMMAND_SPECS: readonly CommandSpec[] = [
  {
    "id": "game.add",
    "path": [
      "game",
      "add"
    ],
    "summary": "Scaffold a new HTML5, Cocos Creator 3.8, or Phaser game entry and register it in games.json",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug",
        "engine"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "pattern": "^[a-z0-9][a-z0-9-]*$"
        },
        "engine": {
          "type": "string",
          "enum": [
            "html5",
            "cocos",
            "phaser"
          ]
        },
        "title": {
          "type": "string"
        },
        "orientation": {
          "type": "string",
          "enum": [
            "portrait",
            "landscape",
            "responsive"
          ]
        },
        "with-solver": {
          "type": "boolean"
        },
        "cover-from": {
          "type": "string",
          "description": "Source image path to crop and encode into portal cover assets (1200x750 JPG + 320/480/960 WebP)"
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "engine": {
          "type": "string"
        },
        "filesCreated": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "registryUpdated": {
          "type": "boolean"
        }
      }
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
      "Adding a new game to an AISaaS game portal or mini-game monorepo"
    ],
    "avoidWhen": [
      "Modifying an existing game's runtime code directly"
    ],
    "examples": [
      "aisaaskit game add alchemy-breaker --engine cocos --json",
      "aisaaskit game add water-sort --engine html5 --json"
    ]
  },
  {
    "id": "game.build",
    "path": [
      "game",
      "build"
    ],
    "summary": "Build HTML5/Phaser or Cocos 3.8 headless packages with asset-db integrity retry, XHS shim injection, and strict 4.00 MB mini-game budget gate",
    "inputSchema": {
      "type": "object",
      "required": [
        "target"
      ],
      "properties": {
        "slug": {
          "type": "string"
        },
        "all": {
          "type": "boolean"
        },
        "engine": {
          "type": "string",
          "enum": [
            "html5",
            "cocos",
            "phaser"
          ]
        },
        "target": {
          "type": "string",
          "enum": [
            "web",
            "wx",
            "tt",
            "xhs"
          ]
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "channel-app-id": {
          "type": "string",
          "description": "Platform mini-game channel AppID override (e.g. WeChat/Douyin/XHS AppID)"
        },
        "dir": {
          "type": "string",
          "description": "Project directory (defaults to cwd)"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "target": {
          "type": "string"
        },
        "outDir": {
          "type": "string"
        },
        "bytes": {
          "type": "number"
        },
        "budgetPass": {
          "type": "boolean"
        },
        "xhsShimInjected": {
          "type": "boolean"
        },
        "attempts": {
          "type": "number"
        }
      }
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
      "Building web or mini-game packages and enforcing the 4.00 MB primary package budget gate"
    ],
    "avoidWhen": [
      "Uploading or submitting builds to remote channels"
    ],
    "examples": [
      "aisaaskit game build alchemy-breaker --target wx --json",
      "aisaaskit game build --all --target xhs --json"
    ]
  },
  {
    "id": "game.pack",
    "path": [
      "game",
      "pack"
    ],
    "summary": "Package a game (or all active games via --all) for external HTML5 portals or domestic mini-game channels while stripping site shells/external fonts and enforcing channel compliance gates",
    "inputSchema": {
      "type": "object",
      "required": [
        "channel"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "Game slug (inferred automatically when content/games.json has a single active game; omit when using --all)"
        },
        "all": {
          "type": "boolean",
          "description": "Package all active games listed in content/games.json"
        },
        "channel": {
          "type": "string",
          "enum": [
            "playgama",
            "crazygames",
            "gd",
            "poki",
            "itch",
            "y8",
            "kongregate",
            "wx",
            "tt",
            "xhs"
          ]
        },
        "source-dir": {
          "type": "string"
        },
        "out-dir": {
          "type": "string"
        },
        "zip-out": {
          "type": "string",
          "description": "Output .zip archive path for portal upload (strips .map and .DS_Store)"
        },
        "inject-bridge": {
          "type": "boolean",
          "description": "Inject portable GameBridge storage shim and rewrite direct localStorage calls for strict portal channels (e.g. Playgama)"
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string",
          "description": "Project directory (defaults to cwd)"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "all": {
          "type": "boolean"
        },
        "channel": {
          "type": "string"
        },
        "bytes": {
          "type": "number"
        },
        "violations": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "packs": {
          "type": "array",
          "items": {
            "type": "object"
          }
        }
      }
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
      "Preparing clean, compliant portal or mini-game channel packages"
    ],
    "avoidWhen": [
      "Deploying the main web portal to Cloudflare Workers"
    ],
    "examples": [
      "aisaaskit game pack marble-merge --channel playgama --json",
      "aisaaskit game pack --all --channel playgama --json",
      "aisaaskit game pack alchemy-breaker --channel y8 --json"
    ]
  },
  {
    "id": "game.walkthrough",
    "path": [
      "game",
      "walkthrough"
    ],
    "summary": "Validate Canvas/WebGL gameplay readiness, blur pause/resume, scroll lock, async CLS=0, and Play Next graph reachability",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug",
        "target"
      ],
      "properties": {
        "slug": {
          "type": "string"
        },
        "all": {
          "type": "boolean",
          "description": "Run walkthrough across all active catalog games"
        },
        "target": {
          "type": "string",
          "enum": [
            "web",
            "portal",
            "minigame"
          ]
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string"
        },
        "url": {
          "type": "string"
        },
        "evidence": {
          "type": "string",
          "description": "Path to pre-captured walkthrough evidence JSON file to evaluate"
        },
        "screenshots-dir": {
          "type": "string",
          "description": "Directory to save walkthrough PNG screenshots (defaults to .aisaas/walkthrough/<slug>)"
        },
        "max-game-ready-ms": {
          "type": "number"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "passed": {
          "type": "number"
        },
        "failed": {
          "type": "number"
        },
        "orphanSlugs": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "assertions": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "screenshots": {
          "type": "array",
          "items": {
            "type": "string"
          }
        }
      }
    },
    "effects": {
      "local": "read",
      "remote": "read"
    },
    "auth": "optional",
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
      "Verifying gameplay UX, WebGL error-freedom, CLS=0, and Play Next graph connectivity before release"
    ],
    "avoidWhen": [
      "Running non-game SaaS billing walkthroughs"
    ],
    "examples": [
      "aisaaskit game walkthrough marble-merge --target web --json"
    ]
  },
  {
    "id": "game.playtest",
    "path": [
      "game",
      "playtest"
    ],
    "summary": "Run interactive Playwright playtest verifying non-blank canvas, input-driven pixel/state mutation, FPS, script assertions, and screenshots",
    "inputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string",
          "description": "Game slug (inferred when content/games.json has a single active game)"
        },
        "all": {
          "type": "boolean",
          "description": "Run interactive playtest across all active catalog games"
        },
        "url": {
          "type": "string",
          "description": "Live game URL (omit to auto-serve local games/<slug> directory)"
        },
        "script": {
          "type": "string",
          "description": "Path to playtest script JSON (defaults to games/<slug>/playtest.json when present)"
        },
        "evidence": {
          "type": "string",
          "description": "Path to pre-captured playtest evidence JSON file to evaluate offline"
        },
        "screenshots-dir": {
          "type": "string",
          "description": "Directory to save playtest PNG screenshots (defaults to .aisaas/playtest/<slug>)"
        },
        "min-fps": {
          "type": "number",
          "description": "Minimum acceptable measured FPS during live playtest (default: 15)"
        },
        "max-game-ready-ms": {
          "type": "number",
          "description": "Maximum wait time in ms for game_ready / canvas boot (default: 8000)"
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "passed": {
          "type": "number"
        },
        "failed": {
          "type": "number"
        },
        "canvasNonBlank": {
          "type": "boolean"
        },
        "canvasPixelDeltaPct": {
          "type": "number"
        },
        "measuredFps": {
          "type": "number"
        },
        "screenshots": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "assertions": {
          "type": "array",
          "items": {
            "type": "object"
          }
        }
      }
    },
    "effects": {
      "local": "write",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "workspace.read",
      "workspace.write"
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
      "Running automated gameplay interaction tests, blank-canvas detection, FPS checks, and screenshot capture for HTML5/Phaser/Web games"
    ],
    "avoidWhen": [
      "Checking channel qualification policies or building mini-game zip archives"
    ],
    "examples": [
      "aisaaskit game playtest water-sort --json",
      "aisaaskit game playtest water-sort --url http://127.0.0.1:4321/games/water-sort/play/ --json"
    ]
  },
  {
    "id": "game.ads.audit",
    "path": [
      "game",
      "ads",
      "audit"
    ],
    "summary": "Audit single ad_provider atomicity, leftover stripAdsense residue, kids/school zero-ad rule, ads.txt, fill-loss ratios, and country/ASN effective RPM anomalies",
    "inputSchema": {
      "type": "object",
      "properties": {
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ]
        },
        "ad-provider": {
          "type": "string",
          "enum": [
            "adsense",
            "h5_ads",
            "portal_interstitial",
            "minigame_rewarded",
            "none"
          ]
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        },
        "findings": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "metrics": {
          "type": "object"
        }
      }
    },
    "effects": {
      "local": "read",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "workspace.read",
      "analytics.read"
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
      "Auditing ad configuration hygiene, switching ad networks, or investigating RPM / fill-rate drops"
    ],
    "avoidWhen": [
      "Modifying ad network credentials directly"
    ],
    "examples": [
      "aisaaskit game ads audit --env production --json"
    ]
  },
  {
    "id": "game.policy.sync",
    "path": [
      "game",
      "policy",
      "sync"
    ],
    "summary": "Load, sync, and diff versioned channel compliance policy packs for domestic mini-games, overseas portals, and AdSense",
    "inputSchema": {
      "type": "object",
      "required": [
        "channel"
      ],
      "properties": {
        "channel": {
          "type": "string",
          "enum": [
            "wx",
            "tt",
            "xhs",
            "playgama",
            "crazygames",
            "gd",
            "y8",
            "kongregate",
            "itch",
            "poki",
            "adsense"
          ]
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "feedback-ticket": {
          "type": "string",
          "description": "Optional review rejection ticket ID to record into durable policy rules"
        },
        "feedback-reason": {
          "type": "string",
          "description": "Optional channel rejection reason to synthesize an automated preflight guard"
        },
        "forbidden-pattern": {
          "type": "string",
          "description": "Optional regex pattern derived from channel rejection to block future regressions"
        },
        "dir": {
          "type": "string"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "channel": {
          "type": "string"
        },
        "version": {
          "type": "string"
        },
        "diff": {
          "type": "object"
        }
      }
    },
    "effects": {
      "local": "write",
      "remote": "read"
    },
    "auth": "optional",
    "risk": "low",
    "permissions": [
      "workspace.write",
      "policy.read"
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
      "Checking for channel policy changes and refreshing local policy-pack snapshots"
    ],
    "avoidWhen": [
      "Bypassing compliance checks"
    ],
    "examples": [
      "aisaaskit game policy sync --channel wx --json",
      "aisaaskit game policy sync --channel adsense --json"
    ]
  },
  {
    "id": "game.policy.check",
    "path": [
      "game",
      "policy",
      "check"
    ],
    "summary": "Run preflight compliance checks for a game (or all active games via --all) against a versioned channel policy pack",
    "inputSchema": {
      "type": "object",
      "required": [
        "channel"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "Game slug (inferred automatically when content/games.json has a single active game; omit when using --all)"
        },
        "all": {
          "type": "boolean",
          "description": "Run policy compliance checks for all active games listed in content/games.json"
        },
        "channel": {
          "type": "string",
          "enum": [
            "wx",
            "tt",
            "xhs",
            "playgama",
            "crazygames",
            "gd",
            "y8",
            "kongregate",
            "itch",
            "poki",
            "adsense"
          ]
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "ok": {
          "type": "boolean"
        },
        "all": {
          "type": "boolean"
        },
        "channel": {
          "type": "string"
        },
        "policyVersion": {
          "type": "string"
        },
        "failedRules": {
          "type": "array",
          "items": {
            "type": "object"
          }
        },
        "a4Blockers": {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "checks": {
          "type": "array",
          "items": {
            "type": "object"
          }
        }
      }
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
      "Verifying qualifications, age ratings, package budget, AI redlines, or AdSense readiness before publishing"
    ],
    "avoidWhen": [
      "Performing runtime gameplay checks"
    ],
    "examples": [
      "aisaaskit game policy check alchemy-breaker --channel wx --json",
      "aisaaskit game policy check --all --channel adsense --json"
    ]
  },
  {
    "id": "game.publish",
    "path": [
      "game",
      "publish"
    ],
    "summary": "Automate build, policy preflight, and preview upload while strictly gating official submission and qualification actions behind A4 human approval",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug",
        "channel",
        "env"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "Game slug to publish"
        },
        "channel": {
          "type": "string",
          "enum": [
            "wx",
            "tt",
            "xhs",
            "playgama",
            "itch",
            "poki",
            "crazygames",
            "gd",
            "y8",
            "kongregate"
          ],
          "description": "Target distribution channel"
        },
        "env": {
          "type": "string",
          "enum": [
            "local",
            "sandbox",
            "production"
          ],
          "description": "Target environment (required for remote publish commands)"
        },
        "mode": {
          "type": "string",
          "enum": [
            "preflight",
            "preview_upload",
            "official_submit"
          ],
          "description": "Publish stage: preflight, preview_upload, or A4-gated official_submit"
        },
        "dry-run": {
          "type": "boolean",
          "description": "Simulate publish preflight without uploading or submitting remotely"
        },
        "bypass-qualification": {
          "type": "boolean",
          "description": "Permanently blocked A4 redline flag (qualification bypass is forbidden)"
        },
        "project": {
          "type": "string",
          "description": "Project ID (alias for --app)"
        },
        "dir": {
          "type": "string",
          "description": "Project directory (defaults to cwd)"
        }
      }
    },
    "outputSchema": {
      "type": "object",
      "properties": {
        "slug": {
          "type": "string"
        },
        "channel": {
          "type": "string"
        },
        "mode": {
          "type": "string"
        },
        "a4GateTriggered": {
          "type": "boolean"
        },
        "requiredHumanAction": {
          "type": "string"
        }
      }
    },
    "effects": {
      "local": "write",
      "remote": "write"
    },
    "auth": "optional",
    "risk": "high",
    "permissions": [
      "workspace.write",
      "channel.publish"
    ],
    "confirmation": "required",
    "mayIncurCost": false,
    "supports": {
      "dryRun": true,
      "async": false,
      "resume": false
    },
    "outputMode": "json",
    "useWhen": [
      "Uploading preview builds to mini-game DevTools/CI or preparing an A4-gated official submission plan"
    ],
    "avoidWhen": [
      "Attempting unattended official mini-game submission or qualification bypass (permanently blocked by A4)"
    ],
    "examples": [
      "aisaaskit game publish alchemy-breaker --channel wx --env sandbox --dry-run --json"
    ]
  }
]
