import { describe, expect, it } from 'vitest'
import { isStubbedExternalAnalyticsConsoleError } from '../services/project/qa/index.js'
import { extractVisibleFaqQuestionsFromHtml } from '../services/project/seo-audit.js'

describe('v0.3.20 QA walkthrough SRI & FAQ scope fixes', () => {
  it('ignores SRI integrity errors exclusively for stubbed external analytics scripts', () => {
    const cfBeaconErr =
      "Failed to find a valid digest in the 'integrity' attribute for resource 'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092' with computed SHA-512 integrity 'z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='. The resource has been blocked."
    expect(isStubbedExternalAnalyticsConsoleError(cfBeaconErr, 'https://anglecue.app')).toBe(true)

    const firstPartySriErr =
      "Failed to find a valid digest in the 'integrity' attribute for resource 'https://anglecue.app/assets/app.js' with computed SHA-512 integrity 'abc'. The resource has been blocked."
    expect(isStubbedExternalAnalyticsConsoleError(firstPartySriErr, 'https://anglecue.app')).toBe(
      false,
    )

    const cdnSriErr =
      "Failed to find a valid digest in the 'integrity' attribute for resource 'https://cdn.example.com/lib.js' with computed SHA-512 integrity 'abc'. The resource has been blocked."
    expect(isStubbedExternalAnalyticsConsoleError(cdnSriErr, 'https://anglecue.app')).toBe(false)
  })

  it('scopes <details><summary> FAQ extraction away from header/nav/footer and non-FAQ UI disclosures', () => {
    const html = `
      <html><body>
        <header><nav><details><summary>Tools ⌄</summary><a href="/t">Tool</a></details></nav></header>
        <main>
          <section class="categories"><details><summary>More categories +</summary><a href="/c">Cat</a></details></section>
          <section class="home-faq" aria-labelledby="faq-title">
            <h2 id="faq-title">Common questions</h2>
            <details><summary>What is the TikTok Shop comment analyzer?</summary><p>Answer 1.</p></details>
            <details><summary>Does AngleCue show which videos sell?</summary><p>Answer 2.</p></details>
          </section>
        </main>
        <footer><details><summary>Legal links</summary></details></footer>
      </body></html>
    `
    expect(extractVisibleFaqQuestionsFromHtml(html)).toEqual([
      'What is the TikTok Shop comment analyzer?',
      'Does AngleCue show which videos sell?',
    ])
  })
  it("handles nested <div> elements inside <div class=\"faq-list\"> without truncating after item 1", () => {
    const html = `
      <div class="faq-list">
        <details class="faq-item" open>
          <summary>Question one?</summary>
          <div class="faq-body">Answer one</div>
        </details>
        <details class="faq-item">
          <summary>Question two?</summary>
          <div class="faq-body">Answer two</div>
        </details>
        <details class="faq-item">
          <summary>Question three?</summary>
          <div class="faq-body">Answer three</div>
        </details>
      </div>
    `
    expect(extractVisibleFaqQuestionsFromHtml(html)).toEqual([
      "Question one?",
      "Question two?",
      "Question three?",
    ])
  })

  it('strips aria-hidden="true" decorative toggle icons (e.g. +) and <svg> inside FAQ <summary>', () => {
    const html = `
      <section id="faq">
        <h2>FAQ</h2>
        <details>
          <summary>Do I need an account to generate a return policy? <span class="toggle" aria-hidden="true">+</span></summary>
          <p>No.</p>
        </details>
        <details>
          <summary><span>Which markets does the compliance check cover?</span> <span aria-hidden="true"><span>+</span></span></summary>
          <p>EU, UK, US, CA, AU.</p>
        </details>
        <details>
          <summary>Is the generated policy legal advice? <svg width="16" height="16"><title>Expand</title><path d="M0 0"/></svg></summary>
          <p>No.</p>
        </details>
      </section>
    `
    expect(extractVisibleFaqQuestionsFromHtml(html)).toEqual([
      'Do I need an account to generate a return policy?',
      'Which markets does the compliance check cover?',
      'Is the generated policy legal advice?',
    ])
  })
})
