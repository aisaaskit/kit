import type { FaqItem } from '../lib/portal'

export const HOME_FAQS: readonly FaqItem[] = [
  {
    question: 'Can I play every puzzle game immediately without signing up?',
    answer:
      'Yes. Every game and step-by-step solver loads directly in your browser with zero login wall and instant keyboard or touch controls.',
  },
  {
    question: 'How do the companion puzzle solvers help you improve?',
    answer:
      'Each solver lets you inspect valid deductions and move sequences with zero layout shift, then jump straight into a fresh playable board.',
  },
] as const
