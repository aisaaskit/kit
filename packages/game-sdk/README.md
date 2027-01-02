# @aisaaskit/game-sdk

Zero-Node browser and Edge runtime SDK for HTML5 game portals and mini-games (Web portals, WeChat, Douyin, Xiaohongshu) — typed iframe `postMessage` bridge, kids-safe ad hygiene guards, and deterministic seeded daily challenges.

- **Docs**: [https://aisaaskit.app/docs](https://aisaaskit.app/docs)
- **GitHub**: [https://github.com/aisaaskit/kit](https://github.com/aisaaskit/kit)

## Install

```bash
pnpm add @aisaaskit/game-sdk zod
# or
npm install @aisaaskit/game-sdk zod
```

## Quickstart

```ts
import {
  buildSpoilerFreeShareCard,
  createPortalIframeClient,
  getUtcDateKey,
  selectDailyItems,
} from '@aisaaskit/game-sdk'

const today = getUtcDateKey()
const puzzles = selectDailyItems(['alchemy', 'nebula', 'quasar', 'prism', 'zenith'], {
  dateKey: today,
  count: 3,
  gameSlug: 'word-spark',
})

const portal = createPortalIframeClient({ gameId: 'word-spark' })
const shareText = buildSpoilerFreeShareCard({
  gameTitle: 'Word Spark',
  dateKey: today,
  scoreLabel: `${puzzles.length}/3 Solved`,
  gridRows: ['🟩🟩🟩'],
  shareUrl: 'https://example.com/play/word-spark',
})
```

## Key Subpath Exports

- `@aisaaskit/game-sdk/bridge` — `createPortalIframeClient`, `createPortalIframeHost`, `detectRuntimeHost` (Web portal + mini-game lifecycle, storage, safe-area insets, and rewarded ads)
- `@aisaaskit/game-sdk/daily-challenge` — `getUtcDateKey`, `createSeededRng`, `seededShuffle`, `selectDailyItems`, `buildSpoilerFreeShareCard`
- `@aisaaskit/game-sdk/ads` — `generateAdSnippet` with COPPA/kids-safe ad placement and frequency hygiene guards
- `@aisaaskit/game-sdk/types` — `isMiniGameChannel` and typed portal/mini-game runtime contracts

## License

MIT
