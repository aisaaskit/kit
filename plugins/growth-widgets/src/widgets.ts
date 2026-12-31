/**
 * Zero-dependency lightweight embeddable HTML & script helpers for Astro, Next.js,
 * Cloudflare Workers SSR, and plain static HTML sites.
 * All user-supplied values are strictly HTML/JS escaped and URLs are protocol-validated to prevent XSS.
 */

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      default:
        return ch
    }
  })
}

/**
 * Serializes a JSON value safely for inline `<script>` embedding:
 * escapes `<`, `>`, `&`, U+2028, and U+2029 so `</script>` breakout or HTML comment
 * injection is impossible.
 */
export function serializeSafeInlineJson(value: unknown): string {
  return (JSON.stringify(value) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function assertSafeHttpOrRelativeUrl(raw: string, field: string, allowRelative = true): string {
  const trimmed = raw.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`Invalid ${field}: must be a non-empty safe URL`)
  }
  if (allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    return trimmed
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid ${field}: "${raw}" is not a valid URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid ${field}: only http:// and https:// URLs are allowed`)
  }
  return parsed.toString()
}

export interface BuiltWithBadgeOptions {
  brandName?: string
  prefixText?: string
  href?: string
  theme?: 'light' | 'dark'
  utmSource?: string
  utmMedium?: string
  utmCampaign?: string
  className?: string
}

/**
 * Renders a self-contained, XSS-safe "Built with AISaaS Kit" attribution badge HTML snippet.
 */
export function renderBuiltWithBadgeHtml(options: BuiltWithBadgeOptions = {}): string {
  const brandName = (options.brandName ?? 'AISaaS Kit').trim() || 'AISaaS Kit'
  const prefixText = (options.prefixText ?? 'Built with').trim() || 'Built with'
  const rawHref = options.href ?? 'https://aisaaskit.app'
  const safeHref = assertSafeHttpOrRelativeUrl(rawHref, 'href', false)
  const parsed = new URL(safeHref)

  const utmSource = (options.utmSource ?? 'built_with_badge').trim()
  const utmMedium = (options.utmMedium ?? 'referral').trim()
  if (utmSource && !parsed.searchParams.has('utm_source')) {
    parsed.searchParams.set('utm_source', utmSource)
  }
  if (utmMedium && !parsed.searchParams.has('utm_medium')) {
    parsed.searchParams.set('utm_medium', utmMedium)
  }
  if (options.utmCampaign?.trim() && !parsed.searchParams.has('utm_campaign')) {
    parsed.searchParams.set('utm_campaign', options.utmCampaign.trim())
  }

  const isDark = options.theme === 'dark'
  const bg = isDark ? '#0f172a' : '#ffffff'
  const color = isDark ? '#f8fafc' : '#0f172a'
  const border = isDark ? '#334155' : '#e2e8f0'
  const accent = isDark ? '#38bdf8' : '#2563eb'
  const classAttr = options.className?.trim()
    ? ` class="${escapeHtml(options.className.trim())}"`
    : ''

  return `<a${classAttr} href="${escapeHtml(parsed.toString())}" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:9999px;border:1px solid ${border};background:${bg};color:${color};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:12px;font-weight:500;line-height:1;text-decoration:none;"><span aria-hidden="true" style="display:inline-block;width:7px;height:7px;border-radius:9999px;background:${accent};"></span><span>${escapeHtml(prefixText)} <strong>${escapeHtml(brandName)}</strong></span></a>`
}

export interface WaitlistWidgetScriptOptions {
  /** POST endpoint for waitlist submissions (e.g. `'/api/growth/waitlist'` or `'https://app.example.com/waitlist'`). */
  endpoint: string
  /** Target container element ID (default: `'aisaas-waitlist'`). */
  containerId?: string
  placeholder?: string
  buttonText?: string
  successHeading?: string
  shareBaseUrl?: string
  source?: string
  nonce?: string
  /** Wrap output in `<script>` tag (default: `true`). */
  includeScriptTag?: boolean
}

/**
 * Renders a zero-dependency vanilla JS waitlist widget script that mounts into `#<containerId>`,
 * auto-reads `?ref=` from URL query params, posts to `endpoint`, and safely renders queue rank
 * & referral link using `textContent` (never untrusted `innerHTML`).
 */
export function renderWaitlistWidgetScript(options: WaitlistWidgetScriptOptions): string {
  const endpoint = assertSafeHttpOrRelativeUrl(options.endpoint, 'endpoint', true)
  const shareBaseUrl = options.shareBaseUrl
    ? assertSafeHttpOrRelativeUrl(options.shareBaseUrl, 'shareBaseUrl', false)
    : ''
  const config = {
    endpoint,
    containerId: (options.containerId ?? 'aisaas-waitlist').trim() || 'aisaas-waitlist',
    placeholder: (options.placeholder ?? 'Enter your email').trim(),
    buttonText: (options.buttonText ?? 'Join Waitlist').trim(),
    successHeading: (options.successHeading ?? "You're on the waitlist!").trim(),
    shareBaseUrl,
    source: (options.source ?? 'waitlist_widget').trim(),
  }

  const js = `(function(){var cfg=${serializeSafeInlineJson(config)};var mount=function(){var root=document.getElementById(cfg.containerId);if(!root||root.dataset.aisaasWaitlistMounted==="1")return;root.dataset.aisaasWaitlistMounted="1";var form=document.createElement("form");form.style.cssText="display:flex;flex-wrap:wrap;gap:8px;max-width:440px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";var input=document.createElement("input");input.type="email";input.required=true;input.placeholder=cfg.placeholder;input.setAttribute("aria-label",cfg.placeholder);input.style.cssText="flex:1 1 220px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;";var hp=document.createElement("input");hp.type="text";hp.name="website";hp.tabIndex=-1;hp.autocomplete="off";hp.style.cssText="position:absolute;left:-9999px;opacity:0;pointer-events:none;";var btn=document.createElement("button");btn.type="submit";btn.textContent=cfg.buttonText;btn.style.cssText="padding:10px 16px;border:0;border-radius:8px;background:#0f172a;color:#fff;font-size:14px;font-weight:600;cursor:pointer;";var status=document.createElement("div");status.setAttribute("role","status");status.style.cssText="width:100%;font-size:13px;color:#334155;margin-top:4px;";form.appendChild(input);form.appendChild(hp);form.appendChild(btn);form.appendChild(status);root.appendChild(form);form.addEventListener("submit",function(ev){ev.preventDefault();btn.disabled=true;status.textContent="Joining...";var qs=new URLSearchParams(window.location.search);var body={email:input.value.trim(),website:hp.value,source:cfg.source,referredByCode:qs.get("ref")||undefined,utm_source:qs.get("utm_source")||undefined,utm_medium:qs.get("utm_medium")||undefined,utm_campaign:qs.get("utm_campaign")||undefined};fetch(cfg.endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){return{ok:r.ok,data:d};});}).then(function(res){if(!res.ok||!res.data||!res.data.ok){status.textContent=(res.data&&res.data.message)||"Could not join waitlist.";btn.disabled=false;return;}status.textContent="";var msg=document.createElement("div");msg.textContent=cfg.successHeading+" Position #"+String(res.data.position||1)+" of "+String(res.data.totalCount||1)+".";status.appendChild(msg);if(res.data.referralCode){var base=cfg.shareBaseUrl||window.location.href.split("?")[0];var sep=base.indexOf("?")===-1?"?":"&";var link=base+sep+"ref="+encodeURIComponent(String(res.data.referralCode));var refRow=document.createElement("div");refRow.style.marginTop="6px";refRow.textContent="Share your referral link: "+link;status.appendChild(refRow);}input.value="";btn.disabled=false;}).catch(function(){status.textContent="Network error. Please try again.";btn.disabled=false;});});};if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",mount);}else{mount();}})();`

  if (options.includeScriptTag === false) {
    return js
  }
  const nonceAttr = options.nonce?.trim() ? ` nonce="${escapeHtml(options.nonce.trim())}"` : ''
  return `<script${nonceAttr}>${js}</script>`
}

export interface FeedbackWidgetScriptOptions {
  /** POST endpoint for feedback submissions (e.g. `'/api/growth/feedback'`). */
  endpoint: string
  buttonText?: string
  title?: string
  placeholder?: string
  position?: 'bottom-right' | 'bottom-left'
  nonce?: string
  /** Wrap output in `<script>` tag (default: `true`). */
  includeScriptTag?: boolean
}

/**
 * Renders a zero-dependency floating feedback & bug report widget script.
 * Uses pure DOM APIs (`createElement` + `textContent`) with strict JSON serialization to prevent XSS.
 */
export function renderFeedbackWidgetScript(options: FeedbackWidgetScriptOptions): string {
  const endpoint = assertSafeHttpOrRelativeUrl(options.endpoint, 'endpoint', true)
  const config = {
    endpoint,
    buttonText: (options.buttonText ?? 'Feedback').trim(),
    title: (options.title ?? 'Send feedback or report a bug').trim(),
    placeholder: (options.placeholder ?? 'Tell us what went wrong or what we should improve...').trim(),
    position: options.position === 'bottom-left' ? 'bottom-left' : 'bottom-right',
  }

  const js = `(function(){var cfg=${serializeSafeInlineJson(config)};var mount=function(){if(document.getElementById("aisaas-feedback-root"))return;var side=cfg.position==="bottom-left"?"left:16px;":"right:16px;";var root=document.createElement("div");root.id="aisaas-feedback-root";root.style.cssText="position:fixed;bottom:16px;"+side+"z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";var trigger=document.createElement("button");trigger.type="button";trigger.textContent=cfg.buttonText;trigger.style.cssText="padding:10px 14px;border-radius:9999px;border:1px solid #334155;background:#0f172a;color:#fff;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 4px 14px rgba(15,23,42,.2);";var panel=document.createElement("form");panel.style.cssText="display:none;flex-direction:column;gap:8px;width:300px;padding:14px;margin-bottom:10px;border-radius:12px;border:1px solid #e2e8f0;background:#fff;color:#0f172a;box-shadow:0 12px 30px rgba(15,23,42,.18);";var heading=document.createElement("div");heading.textContent=cfg.title;heading.style.cssText="font-size:14px;font-weight:600;";var select=document.createElement("select");select.style.cssText="padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;";[["feedback","Feedback"],["bug","Bug report"],["feature","Feature request"]].forEach(function(item){var opt=document.createElement("option");opt.value=item[0];opt.textContent=item[1];select.appendChild(opt);});var msg=document.createElement("textarea");msg.required=true;msg.rows=3;msg.placeholder=cfg.placeholder;msg.style.cssText="padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;resize:vertical;";var email=document.createElement("input");email.type="email";email.placeholder="Email (optional)";email.style.cssText="padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;";var hp=document.createElement("input");hp.type="text";hp.name="website";hp.tabIndex=-1;hp.autocomplete="off";hp.style.cssText="position:absolute;left:-9999px;opacity:0;";var submit=document.createElement("button");submit.type="submit";submit.textContent="Submit";submit.style.cssText="padding:9px 12px;border:0;border-radius:8px;background:#0f172a;color:#fff;font-size:13px;font-weight:600;cursor:pointer;";var status=document.createElement("div");status.setAttribute("role","status");status.style.cssText="font-size:12px;color:#334155;";panel.appendChild(heading);panel.appendChild(select);panel.appendChild(msg);panel.appendChild(email);panel.appendChild(hp);panel.appendChild(submit);panel.appendChild(status);root.appendChild(panel);root.appendChild(trigger);document.body.appendChild(root);trigger.addEventListener("click",function(){panel.style.display=panel.style.display==="none"?"flex":"none";});panel.addEventListener("submit",function(ev){ev.preventDefault();submit.disabled=true;status.textContent="Sending...";var body={category:select.value,message:msg.value.trim(),email:email.value.trim()||undefined,pageUrl:window.location.href,website:hp.value};fetch(cfg.endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){return{ok:r.ok,data:d};});}).then(function(res){if(!res.ok||!res.data||!res.data.ok){status.textContent=(res.data&&res.data.message)||"Submission failed.";submit.disabled=false;return;}status.textContent="Thanks! Your feedback was received.";msg.value="";submit.disabled=false;}).catch(function(){status.textContent="Network error. Please try again.";submit.disabled=false;});});};if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",mount);}else{mount();}})();`

  if (options.includeScriptTag === false) {
    return js
  }
  const nonceAttr = options.nonce?.trim() ? ` nonce="${escapeHtml(options.nonce.trim())}"` : ''
  return `<script${nonceAttr}>${js}</script>`
}
