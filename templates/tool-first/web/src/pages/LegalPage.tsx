import { Link } from '../lib/router'

export interface LegalPageProps {
  kind: 'about' | 'privacy' | 'terms' | 'refund-policy'
}

export function LegalPage({ kind }: LegalPageProps) {
  const heading =
    kind === 'about'
      ? 'About {{APP_NAME}}'
      : kind === 'privacy'
        ? 'Privacy Policy'
        : kind === 'refund-policy'
          ? 'Refund Policy'
          : 'Terms of Service'

  return (
    <article className="max-w-2xl space-y-4">
      <h1 className="m-0 text-3xl font-bold tracking-tight text-slate-950">{heading}</h1>
      {kind === 'about' ? (
        <>
          <p className="text-slate-700">
            {'{{APP_NAME}}'} is a focused web utility built to help writers, editors, and product
            teams check content readiness before publishing. Every analysis runs deterministically
            in isolated Cloudflare Workers so you receive clear structure, heading, reference, and
            length feedback in milliseconds with zero login wall.
          </p>
          <p className="text-slate-700">
            We believe useful publishing tools should be fast, transparent, and respectful of your
            privacy. Your draft text is evaluated on demand without being stored in a database; only
            minimal aggregate metrics are recorded to monitor reliability and guide product
            improvements. Start free immediately, and upgrade to Pro only when you need downloadable
            CSV reports and persistent order history.
          </p>
        </>
      ) : kind === 'privacy' ? (
        <>
          <p className="text-slate-700">
            {'{{APP_NAME}}'} processes draft analysis requests on isolated Cloudflare Workers so
            your writing is evaluated quickly without exposing raw content to third-party trackers.
            Only aggregate readiness scores and word counts are recorded for reliability diagnostics
            — raw draft contents are never retained in our database.
          </p>
          <p className="text-slate-700">
            You can use the core readiness analyzer without creating an account. When you choose to
            sign in with Google, we store only your account identifier, verified email address, and
            optional profile preferences to manage Pro entitlements, billing receipts, and Account
            Center history securely.
          </p>
        </>
      ) : kind === 'refund-policy' ? (
        <>
          <p className="text-slate-700">
            We want every {'{{APP_NAME}}'} customer to feel confident upgrading to Pro. If a Pro
            Monthly subscription or Lifetime Pass purchase does not fit your workflow, you may
            request a full refund within 14 calendar days of the original transaction date — no
            complicated forms or hidden restocking fees required.
          </p>
          <p className="text-slate-700">
            Recurring Pro Monthly subscriptions can be cancelled at any time from your Account
            Center or billing receipt link so you are never charged for future billing cycles. When
            a refund is approved through our payment processor (Paddle or Stripe), funds return to
            your original payment method and Pro export entitlements revert cleanly to the Free
            public tier.
          </p>
        </>
      ) : (
        <>
          <p className="text-slate-700">
            By accessing or using {'{{APP_NAME}}'}, you agree to use the service lawfully and
            refrain from abusing automated API endpoints or attempting to disrupt edge
            infrastructure. Free public analysis is offered on an as-is basis, and optional paid Pro
            subscriptions are billed securely through Paddle and may be cancelled at any time.
          </p>
          <p className="text-slate-700">
            Readiness scores and structural recommendations are informational heuristics designed to
            help improve document clarity, heading hierarchy, and source citation hygiene. They do
            not guarantee specific search engine rankings, traffic outcomes, or third-party platform
            placement.
          </p>
        </>
      )}
      <p className="pt-2">
        <Link to="/" className="font-semibold text-zinc-950 underline underline-offset-4">
          ← Back to {'{{APP_NAME}}'}
        </Link>
      </p>
    </article>
  )
}
