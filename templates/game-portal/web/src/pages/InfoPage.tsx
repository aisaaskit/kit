import gamesCatalog from '../../../content/games.json'
import type { PortalCatalog } from '../lib/portal'

const catalog = gamesCatalog as PortalCatalog

export function InfoPage({ section }: { section: 'about' | 'privacy' | 'terms' | 'contact' }) {
  const sections: Record<typeof section, { title: string; paragraphs: readonly string[] }> = {
    about: {
      title: `About ${catalog.site_name}`,
      paragraphs: [
        `${catalog.site_name} is an independent browser arcade built around instant-play puzzle games, clear strategy guides, and step-by-step deduction solvers. Every game launches directly in your desktop or mobile browser with zero downloads, zero login wall, and stable layouts designed to prevent unexpected visual shifts while you play.`,
        `Each title in our catalog pairs hands-on gameplay with concise rule summaries, practical heuristics, and companion solver tools so players can learn patterns at their own pace. Whether you want a quick five-minute logic break or deeper mastery of sorting, merging, and block-placement mechanics, you can move smoothly between guides, solvers, and live play.`,
      ],
    },
    privacy: {
      title: 'Privacy Policy',
      paragraphs: [
        `${catalog.site_name} is designed around privacy-first browser gameplay without forced account registration or invasive cross-site behavioral tracking. You can open every puzzle game, strategy guide, and interactive solver immediately without submitting personal details, email addresses, or payment information.`,
        `We collect minimal first-party gameplay telemetry—such as page views, game load timing, and session progression—to keep games fast, diagnose rendering bugs, and improve solver accuracy. Any locally saved preferences or puzzle progress remain in your own browser storage and can be cleared whenever you choose through standard browser controls.`,
      ],
    },
    terms: {
      title: 'Terms of Service',
      paragraphs: [
        `By accessing or playing games on ${catalog.site_name}, you agree to use our browser puzzle catalog, strategy guides, and companion solvers for personal, lawful, and non-abusive play. All games and interactive tools are provided free of charge on an as-is basis without warranties of uninterrupted availability.`,
        `Please do not attempt to scrape endpoints excessively, disrupt service infrastructure, or redistribute proprietary game assets without permission. We may update puzzle catalogs, scoring rules, solver algorithms, or these terms over time to maintain performance, security, and a reliable experience for every player.`,
      ],
    },
    contact: {
      title: 'Contact',
      paragraphs: [
        `Have a puzzle idea, strategy guide correction, solver bug report, or accessibility suggestion for ${catalog.site_name}? We welcome feedback from players, game creators, and partner studios who want to improve browser puzzle experiences across desktop and mobile devices.`,
        `When reporting a gameplay or solver issue, please include the game title, browser version, device type, and a short description of the board state or steps to reproduce. Clear reproduction details help our team verify edge cases quickly, ship dependable fixes, and keep every puzzle running smoothly.`,
      ],
    },
  }

  const content = sections[section]

  return (
    <article className="max-w-2xl space-y-4">
      <h1 className="m-0 text-3xl font-bold tracking-tight text-slate-950">{content.title}</h1>
      {content.paragraphs.map((paragraph, index) => (
        <p key={index} className="text-slate-700">
          {paragraph}
        </p>
      ))}
      <p>
        <a href="/" className="font-semibold text-indigo-700 hover:underline">
          ← Back to {catalog.site_name}
        </a>
      </p>
    </article>
  )
}
