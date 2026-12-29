import { PRICING_PLANS } from '../../../shared/pricing'

export interface FaqItem {
  question: string
  answer: string
}

export interface ComparisonRow {
  metric: string
  freeTier: string
  proTier: string
}

export interface RelatedLinkItem {
  href: string
  title: string
  description: string
}

export const LANDING_META = {
  title: '{{APP_NAME}} — Content Readiness Checker',
  description:
    'Run fast, login-free structured analysis with clear metrics and privacy-first reporting.',
  canonicalPath: '/',
} as const

export const ANSWER_CARD = {
  heading: 'How your score works',
  summary:
    'Each draft starts at 50 points. We add 20 points at 30 words, 10 more at 80 words, 10 for a heading and 10 for a link. The score measures structure and length. It cannot predict search rankings.',
  highlights: [
    'Use Markdown or HTML headings to make sections easy to scan.',
    'Include a link to the original source of each important claim.',
  ],
} as const

export const COMPARISON_COLUMNS = ['Capability', 'Free Public Tool', 'Pro Plan'] as const

export const COMPARISON_ROWS: readonly ComparisonRow[] = [
  { metric: 'Analyze text', freeTier: 'Included', proTier: 'Included' },
  { metric: 'Copy summary', freeTier: 'Included', proTier: 'Included' },
  { metric: 'CSV download', freeTier: 'Unavailable', proTier: 'Included' },
] as const

export const FAQ_ITEMS: readonly FaqItem[] = [
  {
    question: 'Do I need an account to use {{APP_NAME}}?',
    answer:
      'No. The core analyzer is publicly accessible with zero login wall so you can run checks immediately.',
  },
  {
    question: 'How does {{APP_NAME}} calculate the readiness score?',
    answer:
      'The analyzer evaluates visible word count, heading hierarchy, and reference link structure to produce a transparent 0-100 score.',
  },
  {
    question: 'Is my submitted text kept private?',
    answer:
      'Yes. Analysis runs on isolated Cloudflare Workers and stores the word count and score. Your draft text is not stored.',
  },
] as const

export const PRICING_FAQ_ITEMS: readonly FaqItem[] = [
  {
    question: 'Can I use {{APP_NAME}} without creating an account?',
    answer:
      'Yes. The Free plan gives instant public access to the analyzer with no signup or credit card required.',
  },
  {
    question: 'What is included in Pro Monthly vs Lifetime Pass?',
    answer:
      `Both Pro options unlock CSV report exports and persistent Account Center order records. ${PRICING_PLANS.pro_monthly.label} bills ${PRICING_PLANS.pro_monthly.priceDisplay}/month and can be cancelled anytime, while ${PRICING_PLANS.lifetime.label} is a single ${PRICING_PLANS.lifetime.priceDisplay} payment when enabled.`,
  },
  {
    question: 'How do I sign in to manage my subscription?',
    answer:
      'Sign in with your Google account on the Login page. Your plan status and order history sync automatically in Account Center.',
  },
] as const

export const RELATED_LINKS: readonly RelatedLinkItem[] = [
  {
    href: '/#workbench',
    title: 'Instant Analyzer Workbench',
    description: 'Paste any snippet and get a deterministic readiness score immediately.',
  },
  {
    href: '/#comparison',
    title: 'Free vs Pro Comparison',
    description: 'Compare analysis and export options.',
  },
  {
    href: '/#faq',
    title: 'Frequently Asked Questions',
    description: 'Read verified answers about privacy, scoring, and public access.',
  },
  {
    href: '/llms.txt',
    title: 'AI Crawler Summary (llms.txt)',
    description: 'Machine-readable overview of capabilities and citation guidance.',
  },
] as const
