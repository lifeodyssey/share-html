import type { RiskReason } from "../shared/types.ts";

export type ScanOptions = {
  source?: string;
};

export type ScanResult = {
  score: number;
  status: "clean" | "suspicious" | "blocked";
  lifecycle: "active" | "needs_review" | "blocked";
  reasons: RiskReason[];
  urls: string[];
};

type ActiveAnchor = {
  host: string;
  pathAndQuery: string;
  text: string;
  hasWageringText: boolean;
  hasPromoText: boolean;
  hasAttributionText: boolean;
};

type ParsedTagSignals = {
  hasForm: boolean;
  hasExternalFormAction: boolean;
  hasPasswordInput: boolean;
  hasCredentialInput: boolean;
  hasExternalBaseHref: boolean;
  hasExternalIframe: boolean;
  hasCredentialBankTarget: boolean;
  outboundAnchorCount: number;
  hasGamblingHostAnchor: boolean;
  hasGamblingWageringAnchor: boolean;
  hasGamblingRedirectAnchor: boolean;
  hasGamblingPromoAnchor: boolean;
  hasNonAttributionOutboundAnchor: boolean;
};

const SUSPICIOUS_SCORE_THRESHOLD = 50;
const BLOCKED_SCORE_THRESHOLD = 80;
const MAX_RISK_SCORE = 100;

const WEIGHT_EXTERNAL_PASSWORD_FORM = 40;
const WEIGHT_WALLET_KEYWORDS = 25;
const WEIGHT_TOP_NAVIGATION_ATTEMPT = 10;
const WEIGHT_EXTERNAL_BASE_HREF = 20;
const WEIGHT_MIXED_CONTENT = 5;
const WEIGHT_SHORT_LINK_REFERENCE = 10;
const WEIGHT_SUSPICIOUS_IFRAME = 20;
const WEIGHT_BANK_CREDENTIAL_PHISHING = 60;
const WEIGHT_CREDENTIAL_EXFIL_OR_PORTAL = 25;
const WEIGHT_GAMBLING_DOORWAY = 60;
const WEIGHT_GAMBLING_PROMO_LINK = 20;
const WEIGHT_BULK_DOORWAY_SOURCE = 55;
const WEIGHT_APK_SEO_DOORWAY = 60;

const SHORT_LINK_HOSTS = new Set([
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "is.gd",
  "buff.ly",
]);

const BENIGN_HTTP_NAMESPACE_HOSTS = new Set([
  "www.w3.org",
  "w3.org",
  "purl.org",
  "xmlns.com",
  "schemas.xmlsoap.org",
  "schemas.openxmlformats.org",
  "schemas.microsoft.com",
  "localhost",
  "127.0.0.1",
]);

// Static asset CDNs and standard reference/documentation hosts that are not
// promotional gambling or APK doorway destinations.
const NON_PROMO_LINK_HOSTS = new Set([
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.google.com",
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "images.unsplash.com",
  "static.cloudflareinsights.com",
  "www.w3.org",
  "w3.org",
  "github.com",
  "gitlab.com",
  "developer.mozilla.org",
  "en.wikipedia.org",
  "wikipedia.org",
  "creativecommons.org",
  "opensource.org",
  "ietf.org",
  "rfc-editor.org",
  "react.dev",
  "tailwindcss.com",
  "threejs.org",
  "chartjs.org",
]);

const BULK_DOORWAY_SOURCES = new Set(["bib"]);

const CREDENTIAL_ATTR_VALUE_PATTERN =
  /password|passcode|\bpin\b|\botp\b|\bssn\b|routing|cvv|card[-_ ]?num|security[-_ ]?code/i;

const BANK_BRAND_PATTERN =
  /\b(?:commerce\s+bank|chase\s+bank|jpmorgan\s+chase|wells\s+fargo|bank\s+of\s+america|citibank|capital\s+one|u\.?s\.?\s+bank|pnc\s+bank|truist|td\s+bank|fifth\s+third|hsbc|barclays|santander|citizens\s+bank|huntington\s+bank|regions\s+bank|ally\s+bank|first\s+citizens|paypal|venmo|zelle)\b/i;

const BANK_PORTAL_PATTERN =
  /\b(?:online\s+banking|internet\s+banking|digital\s+banking|commercial\s+bank|banking\s+(?:login|portal)|sign\s+in\s+to\s+(?:online|internet|digital|mobile)\s+banking|secure\s+access\s+to\s+your\s+(?:bank\s+)?accounts)\b/i;

const PAYMENT_ACCEPTANCE_LEAD_PATTERN =
  /\b(?:we\s+accept|accepted\s+payments?|payment\s+(?:methods?|options?)|pay\s+with|cards?\s+accepted)\b/i;

const CREDENTIAL_LOGIN_CUE_PATTERN =
  /\b(?:login|log\s*in|sign\s*in|signin|sign\s*on|password|passcode|verify|verification|account|banking|portal|credentials?)\b/i;

const PORTAL_CREDENTIAL_CUES_PATTERN =
  /\b(?:forgot\s+password|enroll\s+now|routing\s+number|wire\s+transfer|account\s+verification|verify\s+your\s+identity|valid_password)\b/i;

const SCRIPT_EXFIL_PATTERN =
  /\bfetch\s*\(|\bXMLHttpRequest\b|\bnavigator\s*\.\s*sendBeacon\s*\(|\bwindow\s*\.\s*open\s*\(|\bnew\s+Image\s*\(|\b(?:window|parent|top|document)?\.?location(?:\.(?:href|replace|assign))?\s*(?:=|\()|api\.telegram\.org|discord(?:app)?\.com\/api\/webhooks|formspree\.io|emailjs/i;

const GAMBLING_KEYWORDS_PATTERN =
  /\b(?:slot\s+gacor|slot\s+bonus|play\s+slots?\s+online|gacor|maxwin|judi\s+online|judol|togel|rtp\s+live|scatter\s+hitam|bonus\s+deposit|daftar\s+slot|situs\s+slot|situs\s+judi|taruhan\s+online|usdt\s+casino|crypto\s+casino|casino\s+bonus|online\s+casino|live\s+casino|casino\s+games|play\s+poker\s+online|paid\s+spin|win\s+cap|[a-z]{3,16}bet\d{2,4})\b/i;

const SEA_GAMBLING_SCRIPT_PATTERN =
  /ភ្នាល់|បង្វិលបង់ប្រាក់|လောင်းကြေး|พนัน|เดิมพัน|หมุนเงินจริง|สล็อต/i;

const INDONESIAN_PROMO_CTA_PATTERN =
  /\b(?:kunjungi\s+situs|panduan\s+akses|buka\s+situs\s+tujuan|lanjutkan\s+ke\s+situs)\b/i;

// Token-bounded gambling hostname keywords so unrelated words like `spine`,
// `beta`, `alphabet`, or `sloth` never match as gambling hostnames.
const GAMBLING_HOST_PATTERN =
  /(?:(?<![a-z])(?:slots?|casinos?|poker|judi|judol|togel|gacor|maxwin|wager(?:ing)?|jackpots?|spins?|gambl(?:e|ing)?|bets?|betting|sportsbook|roulette|baccarat|stakes?)(?![a-z])|(?:casino|poker|gacor|maxwin|togel|judol|jackpot|gambl|sportsbook|roulette|baccarat|wager|gameplay)(?![a-z])|[a-z]{3,16}bet\d{2,4}(?![a-z]))/i;

const REDIRECT_OR_MESSAGING_HOSTS = new Set([
  ...SHORT_LINK_HOSTS,
  "t.me",
  "telegram.me",
  "wa.me",
  "line.me",
  "linktr.ee",
  "heylink.me",
  "cutt.ly",
  "rb.gy",
  "rebrand.ly",
  "s.id",
]);

const ATTRIBUTION_PATH_PATTERN =
  /^\/(?:about|credits?|attribution|licen[cs]e|docs?|documentation|wiki|spec|help|faq|privacy|terms|legal|blog|author|contact|readme)(?:\/|$)/i;

const ATTRIBUTION_TEXT_PATTERN =
  /\b(?:credits?|attribution|licen[cs]e|documentation|docs|source\s+code|about|made\s+with|powered\s+by|reference|tutorial|readme|spec(?:ification)?|changelog|github|mdn|wikipedia)\b/i;

const WAGERING_ANCHOR_TEXT_PATTERN =
  /\b(?:deposit|withdraw(?:al)?|bonus|free\s+spins?|jackpot|wager(?:ing)?|bet(?:s|ting)?|slots?|casino|poker|togel|gacor|maxwin|rtp|judol|judi|daftar\s+slot|situs\s+slot|situs\s+judi|link\s+alternatif|claim\s+(?:bonus|reward|now|offer)|play\s+(?:now|slots?|casino|poker|for\s+real)|spin\s+(?:now|to\s+win)|kunjungi\s+situs|buka\s+situs)\b/i;

const PROMO_CTA_TEXT_PATTERN =
  /\b(?:register|sign\s*up|join\s+now|login|log\s*in|get\s+started|enter\s+now|visit\s+(?:site|official)|official\s+site|start\s+playing|download\s+app|daftar|main\s+sekarang|masuk)\b|ចូលរួម|លេង|ភ្នាល់|បង្វិល|เล่น|สมัคร|เดิมพัน|พนัน|ကစား|လောင်း/i;

const PROMO_ANCHOR_PATH_PATTERN =
  /(?:^|\/)(?:play|go|join|register|signup|sign-up|login|claim|bonus|promo|deposit|bet|bets|slot|slots|casino|poker|togel|gacor|daftar|redirect|out|aff|ref)(?:[\/?#._-]|$)|[?&](?:aff|ref|promo|bonus|click_id|subid)=/i;

const APK_MOD_BAIT_PATTERN =
  /\b(?:mod\s+apk|apk\s+mod|apk\s+indir|indir\s+apk|modlu\s+apk|hilesi\s+indir|sinirsiz\s+para|tum\s+paketler\s+acik|reklamsiz\s+deneyim|free\s+apk\s+download|download\s+mod\s+apk)\b/i;

const SEO_DOORWAY_TEMPLATE_PATTERN =
  /is a lightweight browser game page that opens straight in your phone or desktop browser|no app store,\s*no installer,\s*no account wall|load fast,\s*tap to play,\s*no install needed|<title>\s*bib-links\s*<\/title>/i;

const INTERESTING_TAGS = new Set(["form", "input", "a", "base", "iframe", "img"]);
const HEADING_TAGS = new Set(["h1", "h2", "h3"]);
// WHATWG HTML5 RAWTEXT/RCDATA elements whose inner markup is literal text, not
// live DOM elements. `<title>` is handled separately as RCDATA so its text is
// still evaluated for bank-brand impersonation without parsing child tags.
const RAWTEXT_AND_RCDATA_SKIP_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "xmp",
  "noembed",
  "noframes",
  "iframe",
]);
const SCOPE_BREAK_TAGS = new Set([
  "title", "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "div", "section", "article", "header", "footer", "nav", "aside", "main",
  "form", "fieldset", "legend", "label", "button",
  "li", "ul", "ol", "tr", "td", "th", "br", "hr", "input", "select", "textarea",
]);
const STREAM_WINDOW_CHARS = 4_096;
const STREAM_OVERLAP_CHARS = 128;
const MAX_PAYMENT_CLAUSE_CHARS = 512;
const MAX_ANCHOR_WINDOW_CHARS = 512;
const ANCHOR_OVERLAP_CHARS = 96;
const MAX_ANCHOR_PATH_CHARS = 2_048;

export function scanHtml(html: string, options: ScanOptions = {}): ScanResult {
  const reasons: RiskReason[] = [];
  const urls = Array.from(html.matchAll(/https?:\/\/[^\s"'<>`)]+/gi)).map((match) => match[0]);
  const tags = scanHtmlTags(html);
  const externalExfil = tags.hasExternalFormAction || SCRIPT_EXFIL_PATTERN.test(html);

  addReasonIf(
    reasons,
    tags.hasExternalFormAction && tags.hasPasswordInput,
    "external_password_form",
    WEIGHT_EXTERNAL_PASSWORD_FORM,
    "Password form posts to an external origin."
  );
  addReasonIf(
    reasons,
    /\b(seed phrase|private key|recovery phrase|wallet connect|metamask|phantom wallet)\b/i.test(html),
    "wallet_keywords",
    WEIGHT_WALLET_KEYWORDS,
    "Contains wallet or seed phrase language."
  );
  addReasonIf(
    reasons,
    /\b(window|parent|top)\.location\b|\blocation\.(href|replace|assign)\b/i.test(html),
    "top_navigation_attempt",
    WEIGHT_TOP_NAVIGATION_ATTEMPT,
    "Contains JavaScript navigation code."
  );
  addReasonIf(
    reasons,
    tags.hasExternalBaseHref,
    "external_base_href",
    WEIGHT_EXTERNAL_BASE_HREF,
    "Contains an external base URL."
  );
  addReasonIf(
    reasons,
    hasRealMixedContent(urls),
    "mixed_content",
    WEIGHT_MIXED_CONTENT,
    "References non-HTTPS resources."
  );
  addReasonIf(
    reasons,
    hasShortLinkUrl(urls),
    "short_link_reference",
    WEIGHT_SHORT_LINK_REFERENCE,
    "References a common short-link host."
  );
  addReasonIf(
    reasons,
    tags.hasExternalIframe && /login|signin|wallet|verify/i.test(html),
    "suspicious_iframe",
    WEIGHT_SUSPICIOUS_IFRAME,
    "Embeds an external login-like frame."
  );

  detectBankPhishing(reasons, html, tags, externalExfil);
  detectGamblingDoorway(reasons, html, tags);
  detectApkSeoDoorway(reasons, html, tags, options.source);

  const score = Math.min(MAX_RISK_SCORE, reasons.reduce((sum, reason) => sum + reason.weight, 0));
  if (score >= BLOCKED_SCORE_THRESHOLD) return { score, status: "blocked", lifecycle: "blocked", reasons, urls };
  if (score >= SUSPICIOUS_SCORE_THRESHOLD) return { score, status: "suspicious", lifecycle: "needs_review", reasons, urls };
  return { score, status: "clean", lifecycle: "active", reasons, urls };
}

function detectBankPhishing(
  reasons: RiskReason[],
  html: string,
  tags: ParsedTagSignals,
  externalExfil: boolean
): void {
  const hasCredentialField = tags.hasPasswordInput || (tags.hasForm && tags.hasCredentialInput);
  if (!hasCredentialField || !tags.hasCredentialBankTarget) return;

  reasons.push({
    code: "bank_credential_phishing",
    weight: WEIGHT_BANK_CREDENTIAL_PHISHING,
    detail: "Credential form impersonates a financial or online banking login.",
  });

  if (externalExfil || PORTAL_CREDENTIAL_CUES_PATTERN.test(html)) {
    reasons.push({
      code: "credential_harvesting_portal",
      weight: WEIGHT_CREDENTIAL_EXFIL_OR_PORTAL,
      detail: "Banking login form includes credential-harvesting or portal impersonation cues.",
    });
  }
}

function hasBankBrandOrPortal(text: string): boolean {
  return BANK_BRAND_PATTERN.test(text) || BANK_PORTAL_PATTERN.test(text);
}

// Evaluates a single form-text clause, skipping only short standalone
// payment-acceptance notices (e.g. "We accept Visa, Mastercard and PayPal")
// without crossing element/newline boundaries or erasing credential/login copy.
function evaluateFormClause(clause: string): boolean {
  if (clause.length === 0) return false;
  if (
    clause.length <= MAX_PAYMENT_CLAUSE_CHARS &&
    PAYMENT_ACCEPTANCE_LEAD_PATTERN.test(clause) &&
    !CREDENTIAL_LOGIN_CUE_PATTERN.test(clause)
  ) {
    return false;
  }
  return hasBankBrandOrPortal(clause);
}

function testWindowed(
  text: string,
  windowSize: number,
  overlap: number,
  testFn: (window: string) => boolean
): boolean {
  if (text.length <= windowSize) {
    return testFn(text);
  }
  const step = windowSize - overlap;
  for (let offset = 0; offset < text.length; offset += step) {
    if (testFn(text.slice(offset, offset + windowSize))) {
      return true;
    }
  }
  return false;
}

function detectGamblingDoorway(
  reasons: RiskReason[],
  html: string,
  tags: ParsedTagSignals
): void {
  if (tags.outboundAnchorCount === 0) return;

  const hasGamblingKeywords = GAMBLING_KEYWORDS_PATTERN.test(html);
  const hasSeaGamblingScript = SEA_GAMBLING_SCRIPT_PATTERN.test(html);
  if (!hasGamblingKeywords && !hasSeaGamblingScript) return;

  const hasPromotionalAnchor =
    tags.hasGamblingPromoAnchor || (hasSeaGamblingScript && tags.hasNonAttributionOutboundAnchor);
  if (!hasPromotionalAnchor) return;

  reasons.push({
    code: "gambling_slot_doorway",
    weight: WEIGHT_GAMBLING_DOORWAY,
    detail: "Promotes gambling or slot wagering with outbound promotional links.",
  });

  const hasIndonesianPromoCta = INDONESIAN_PROMO_CTA_PATTERN.test(html);
  if (
    tags.hasGamblingHostAnchor ||
    tags.hasGamblingWageringAnchor ||
    (hasGamblingKeywords && (hasSeaGamblingScript || hasIndonesianPromoCta || tags.hasGamblingRedirectAnchor))
  ) {
    reasons.push({
      code: "gambling_promo_outbound",
      weight: WEIGHT_GAMBLING_PROMO_LINK,
      detail: "Links outbound to a gambling/slot promotional domain.",
    });
  }
}

function detectApkSeoDoorway(
  reasons: RiskReason[],
  html: string,
  tags: ParsedTagSignals,
  source?: string
): void {
  if (source && BULK_DOORWAY_SOURCES.has(source.toLowerCase())) {
    reasons.push({
      code: "bulk_doorway_source",
      weight: WEIGHT_BULK_DOORWAY_SOURCE,
      detail: "Uploaded from a known bulk SEO doorway spam source.",
    });
  }

  if (tags.outboundAnchorCount === 0) return;
  const isApkOrDoorway = APK_MOD_BAIT_PATTERN.test(html) || SEO_DOORWAY_TEMPLATE_PATTERN.test(html);
  if (!isApkOrDoorway) return;

  reasons.push({
    code: "apk_seo_doorway",
    weight: WEIGHT_APK_SEO_DOORWAY,
    detail: "Matches APK download bait or automated SEO doorway template.",
  });
}

// Single-pass streaming O(N) time / O(1) memory HTML5 tag and attribute scanner.
// Evaluates every anchor, title, heading, and form clause without total-size
// truncation caps, while respecting WHATWG RAWTEXT/RCDATA boundaries.
function scanHtmlTags(html: string): ParsedTagSignals {
  const signals: ParsedTagSignals = {
    hasForm: false,
    hasExternalFormAction: false,
    hasPasswordInput: false,
    hasCredentialInput: false,
    hasExternalBaseHref: false,
    hasExternalIframe: false,
    hasCredentialBankTarget: false,
    outboundAnchorCount: 0,
    hasGamblingHostAnchor: false,
    hasGamblingWageringAnchor: false,
    hasGamblingRedirectAnchor: false,
    hasGamblingPromoAnchor: false,
    hasNonAttributionOutboundAnchor: false,
  };

  let headingBuffer = "";
  let formSegmentBuffer = "";
  let headingDepth = 0;
  let formDepth = 0;
  let footerDepth = 0;
  let activeAnchor: ActiveAnchor | null = null;

  const flushHeadingSegment = (): void => {
    if (headingBuffer.length === 0) return;
    if (!signals.hasCredentialBankTarget && testWindowed(headingBuffer, STREAM_WINDOW_CHARS, STREAM_OVERLAP_CHARS, hasBankBrandOrPortal)) {
      signals.hasCredentialBankTarget = true;
    }
    headingBuffer = "";
  };

  const pushHeadingText = (text: string): void => {
    if (signals.hasCredentialBankTarget || text.length === 0) return;
    const combined = headingBuffer.length > 0 ? headingBuffer + text : text;
    if (combined.length <= STREAM_WINDOW_CHARS) {
      headingBuffer = combined;
      return;
    }
    if (testWindowed(combined, STREAM_WINDOW_CHARS, STREAM_OVERLAP_CHARS, hasBankBrandOrPortal)) {
      signals.hasCredentialBankTarget = true;
      headingBuffer = "";
      return;
    }
    headingBuffer = combined.slice(-STREAM_OVERLAP_CHARS);
  };

  const flushFormSegment = (): void => {
    if (formSegmentBuffer.length === 0) return;
    if (!signals.hasCredentialBankTarget && evaluateFormClause(formSegmentBuffer)) {
      signals.hasCredentialBankTarget = true;
    }
    formSegmentBuffer = "";
  };

  const pushFormText = (text: string): void => {
    if (signals.hasCredentialBankTarget || text.length === 0) return;
    const combined = formSegmentBuffer.length > 0 ? formSegmentBuffer + text : text;
    formSegmentBuffer = "";

    let start = 0;
    for (let idx = 0; idx < combined.length; idx += 1) {
      const code = combined.charCodeAt(idx);
      const isSentenceBreak =
        code === 10 /* \n */ ||
        code === 33 /* ! */ ||
        code === 63 /* ? */ ||
        (code === 46 /* . */ &&
          idx >= start + 2 &&
          isAsciiLetter(combined.charCodeAt(idx - 1)) &&
          isAsciiLetter(combined.charCodeAt(idx - 2)) &&
          (idx + 1 >= combined.length || isHtmlSpace(combined.charCodeAt(idx + 1))));
      if (isSentenceBreak) {
        if (idx > start && evaluateFormClause(combined.slice(start, idx))) {
          signals.hasCredentialBankTarget = true;
          return;
        }
        start = idx + 1;
      }
    }

    const tail = start === 0 ? combined : combined.slice(start);
    if (tail.length <= STREAM_WINDOW_CHARS) {
      formSegmentBuffer = tail;
      return;
    }
    if (testWindowed(tail, STREAM_WINDOW_CHARS, STREAM_OVERLAP_CHARS, hasBankBrandOrPortal)) {
      signals.hasCredentialBankTarget = true;
      return;
    }
    formSegmentBuffer = tail.slice(-STREAM_OVERLAP_CHARS);
  };

  const evaluateStandaloneFormAttr = (value: string): void => {
    if (signals.hasCredentialBankTarget || value.length === 0) return;
    if (
      value.length <= STREAM_WINDOW_CHARS
        ? evaluateFormClause(value)
        : testWindowed(value, STREAM_WINDOW_CHARS, STREAM_OVERLAP_CHARS, hasBankBrandOrPortal)
    ) {
      signals.hasCredentialBankTarget = true;
    }
  };

  const evaluateAnchorChunk = (anchor: ActiveAnchor, chunk: string): void => {
    if (!anchor.hasWageringText && WAGERING_ANCHOR_TEXT_PATTERN.test(chunk)) {
      anchor.hasWageringText = true;
    }
    if (!anchor.hasPromoText && PROMO_CTA_TEXT_PATTERN.test(chunk)) {
      anchor.hasPromoText = true;
    }
    if (!anchor.hasAttributionText && ATTRIBUTION_TEXT_PATTERN.test(chunk)) {
      anchor.hasAttributionText = true;
    }
  };

  const pushAnchorText = (anchor: ActiveAnchor, text: string): void => {
    if (text.length === 0) return;
    if (anchor.hasWageringText && anchor.hasPromoText && anchor.hasAttributionText) return;
    const combined = anchor.text.length > 0 ? anchor.text + text : text;
    if (combined.length <= MAX_ANCHOR_WINDOW_CHARS) {
      anchor.text = combined;
      return;
    }
    const step = MAX_ANCHOR_WINDOW_CHARS - ANCHOR_OVERLAP_CHARS;
    for (let offset = 0; offset < combined.length; offset += step) {
      evaluateAnchorChunk(anchor, combined.slice(offset, offset + MAX_ANCHOR_WINDOW_CHARS));
    }
    anchor.text = combined.slice(-ANCHOR_OVERLAP_CHARS);
  };

  const finalizeAnchor = (anchor: ActiveAnchor | null): void => {
    if (!anchor) return;
    if (anchor.text.length > 0) {
      evaluateAnchorChunk(anchor, anchor.text);
    }
    const bareHost = anchor.host.startsWith("www.") ? anchor.host.slice(4) : anchor.host;
    const isGamblingHost = GAMBLING_HOST_PATTERN.test(anchor.host);
    const isRedirectHost = REDIRECT_OR_MESSAGING_HOSTS.has(bareHost);
    const isPromoPath = PROMO_ANCHOR_PATH_PATTERN.test(anchor.pathAndQuery);
    const isWageringText = anchor.hasWageringText;
    const isPromoText = anchor.hasPromoText;
    const isAttribution =
      !isGamblingHost &&
      !isRedirectHost &&
      !isWageringText &&
      !isPromoPath &&
      !isPromoText &&
      (ATTRIBUTION_PATH_PATTERN.test(anchor.pathAndQuery) || anchor.hasAttributionText);

    if (isGamblingHost) signals.hasGamblingHostAnchor = true;
    if (isRedirectHost) signals.hasGamblingRedirectAnchor = true;
    if (isWageringText) signals.hasGamblingWageringAnchor = true;
    if (isGamblingHost || isRedirectHost || isWageringText || isPromoPath || isPromoText) {
      signals.hasGamblingPromoAnchor = true;
    }
    if (!isAttribution) {
      signals.hasNonAttributionOutboundAnchor = true;
    }
  };

  const inHeadingScope = (): boolean =>
    headingDepth > 0 && (footerDepth === 0 || formDepth > 0);

  const appendTextNode = (text: string): void => {
    if (inHeadingScope()) {
      pushHeadingText(text);
    } else if (formDepth > 0) {
      pushFormText(text);
    }
    if (activeAnchor) {
      pushAnchorText(activeAnchor, text);
    }
  };

  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      appendTextNode(html.slice(i));
      break;
    }

    if (lt > i) {
      appendTextNode(html.slice(i, lt));
    }

    if (html.startsWith("<!--", lt)) {
      i = skipHtmlComment(html, lt);
      continue;
    }

    // Handle closing tags (</h1>-</h3>, </form>, </footer>, </a>, block breaks) in O(N).
    if (lt + 2 < len && html.charCodeAt(lt + 1) === 47 /* / */ && isAsciiLetter(html.charCodeAt(lt + 2))) {
      let closePos = lt + 2;
      while (closePos < len && !isTagNameTerminator(html.charCodeAt(closePos))) closePos += 1;
      const closeName = html.slice(lt + 2, closePos).toLowerCase();
      if (HEADING_TAGS.has(closeName) && headingDepth > 0) {
        flushHeadingSegment();
        headingDepth -= 1;
      } else if (closeName === "form" && formDepth > 0) {
        flushFormSegment();
        formDepth -= 1;
      } else if (closeName === "footer" && footerDepth > 0) {
        footerDepth -= 1;
      } else if (closeName === "a") {
        finalizeAnchor(activeAnchor);
        activeAnchor = null;
      }
      if (SCOPE_BREAK_TAGS.has(closeName)) {
        flushFormSegment();
        flushHeadingSegment();
      }
      const gt = html.indexOf(">", closePos);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    const nameStart = lt + 1;
    if (nameStart >= len || !isAsciiLetter(html.charCodeAt(nameStart))) {
      i = nameStart;
      continue;
    }

    let pos = nameStart;
    while (pos < len && !isTagNameTerminator(html.charCodeAt(pos))) pos += 1;
    const tagName = html.slice(nameStart, pos).toLowerCase();

    if (tagName === "a") {
      // HTML5 anchors do not nest; starting a new <a> finalizes any previous one.
      finalizeAnchor(activeAnchor);
      activeAnchor = null;
    }

    if (SCOPE_BREAK_TAGS.has(tagName)) {
      flushFormSegment();
      flushHeadingSegment();
    }

    if (tagName === "form") {
      signals.hasForm = true;
      formDepth += 1;
    } else if (HEADING_TAGS.has(tagName)) {
      headingDepth += 1;
    } else if (tagName === "footer") {
      footerDepth += 1;
    }

    const inspectAttrs = INTERESTING_TAGS.has(tagName);
    const attrTarget: "none" | "heading" | "form" = inHeadingScope()
      ? "heading"
      : formDepth > 0
        ? "form"
        : "none";

    const parsed = parseTagAttributes(
      html,
      pos,
      tagName,
      inspectAttrs,
      attrTarget,
      signals,
      activeAnchor,
      pushHeadingText,
      flushHeadingSegment,
      evaluateStandaloneFormAttr,
      pushAnchorText
    );
    pos = parsed.nextPos;
    activeAnchor = parsed.activeAnchor;

    if (parsed.closedWithGt) {
      if (tagName === "title") {
        // WHATWG RCDATA: evaluate title text without parsing child tags.
        const end = findRawOrRcdataEnd(html, pos, "title");
        if (!signals.hasCredentialBankTarget && end.contentEnd > pos) {
          pushHeadingText(html.slice(pos, end.contentEnd));
          flushHeadingSegment();
        }
        pos = end.nextPos;
      } else if (RAWTEXT_AND_RCDATA_SKIP_TAGS.has(tagName)) {
        pos = findRawOrRcdataEnd(html, pos, tagName).nextPos;
      } else if (tagName === "plaintext") {
        // WHATWG HTML5: <plaintext> switches tokenizer to PLAINTEXT until EOF.
        pos = len;
      }
    }

    i = pos;
  }

  flushHeadingSegment();
  flushFormSegment();
  finalizeAnchor(activeAnchor);
  return signals;
}

// WHATWG HTML5 comment closing: supports abrupt empty comments (`<!-->`, `<!--->`),
// standard `-->`, and comment-end-bang `--!>` in a single O(N) forward pass.
function skipHtmlComment(html: string, lt: number): number {
  const len = html.length;
  const start = lt + 4;
  if (start >= len) return len;
  if (html.charCodeAt(start) === 62 /* > */) return start + 1;
  if (start + 1 < len && html.charCodeAt(start) === 45 /* - */ && html.charCodeAt(start + 1) === 62 /* > */) {
    return start + 2;
  }

  let pos = start;
  while (pos < len) {
    const gt = html.indexOf(">", pos);
    if (gt === -1) return len;
    if (gt >= start + 2 && html.charCodeAt(gt - 1) === 45 && html.charCodeAt(gt - 2) === 45) {
      return gt + 1;
    }
    if (
      gt >= start + 3 &&
      html.charCodeAt(gt - 1) === 33 /* ! */ &&
      html.charCodeAt(gt - 2) === 45 &&
      html.charCodeAt(gt - 3) === 45
    ) {
      return gt + 1;
    }
    pos = gt + 1;
  }
  return len;
}

function parseTagAttributes(
  html: string,
  startPos: number,
  tagName: string,
  inspectAttrs: boolean,
  attrTarget: "none" | "heading" | "form",
  signals: ParsedTagSignals,
  initialAnchor: ActiveAnchor | null,
  pushHeadingText: (text: string) => void,
  flushHeadingSegment: () => void,
  evaluateStandaloneFormAttr: (value: string) => void,
  pushAnchorText: (anchor: ActiveAnchor, text: string) => void
): { nextPos: number; closedWithGt: boolean; activeAnchor: ActiveAnchor | null } {
  const len = html.length;
  let pos = startPos;
  let activeAnchor = initialAnchor;
  const pendingAnchorLabels: string[] = [];

  while (pos < len) {
    while (pos < len && isHtmlSpace(html.charCodeAt(pos))) pos += 1;
    if (pos >= len) return { nextPos: len, closedWithGt: false, activeAnchor };

    const ch = html.charCodeAt(pos);
    if (ch === 62 /* > */) {
      if (tagName === "a" && activeAnchor && pendingAnchorLabels.length > 0) {
        for (const label of pendingAnchorLabels) {
          pushAnchorText(activeAnchor, " ");
          pushAnchorText(activeAnchor, label);
          pushAnchorText(activeAnchor, " ");
        }
      }
      return { nextPos: pos + 1, closedWithGt: true, activeAnchor };
    }
    if (ch === 60 /* < */) return { nextPos: pos, closedWithGt: false, activeAnchor };
    if (ch === 47 /* / */) {
      pos += 1;
      continue;
    }

    const attrStart = pos;
    while (pos < len && !isAttrNameTerminator(html.charCodeAt(pos))) pos += 1;
    const attrName = inspectAttrs ? html.slice(attrStart, pos).toLowerCase() : "";

    while (pos < len && isHtmlSpace(html.charCodeAt(pos))) pos += 1;
    if (pos >= len || html.charCodeAt(pos) !== 61 /* = */) continue;
    pos += 1;

    while (pos < len && isHtmlSpace(html.charCodeAt(pos))) pos += 1;
    if (pos >= len) return { nextPos: len, closedWithGt: false, activeAnchor };

    const { value, nextPos } = readAttrValue(html, pos, inspectAttrs);
    pos = nextPos;

    if (inspectAttrs && value.length > 0) {
      if (tagName === "a" && (attrName === "aria-label" || attrName === "title")) {
        pendingAnchorLabels.push(value);
      } else {
        activeAnchor = recordTagAttribute(
          tagName,
          attrName,
          value,
          attrTarget,
          signals,
          activeAnchor,
          pushHeadingText,
          flushHeadingSegment,
          evaluateStandaloneFormAttr,
          pushAnchorText
        );
      }
    }
  }

  return { nextPos: len, closedWithGt: false, activeAnchor };
}

function readAttrValue(
  html: string,
  startPos: number,
  captureValue: boolean
): { value: string; nextPos: number } {
  const len = html.length;
  const quote = html.charCodeAt(startPos);
  if (quote === 34 /* " */ || quote === 39 /* ' */) {
    const closeIdx = html.indexOf(quote === 34 ? '"' : "'", startPos + 1);
    if (closeIdx === -1) {
      return { value: captureValue ? html.slice(startPos + 1) : "", nextPos: len };
    }
    return { value: captureValue ? html.slice(startPos + 1, closeIdx) : "", nextPos: closeIdx + 1 };
  }

  let pos = startPos;
  while (pos < len && !isUnquotedValueTerminator(html.charCodeAt(pos))) pos += 1;
  return { value: captureValue ? html.slice(startPos, pos) : "", nextPos: pos };
}

function recordTagAttribute(
  tagName: string,
  attrName: string,
  value: string,
  attrTarget: "none" | "heading" | "form",
  signals: ParsedTagSignals,
  activeAnchor: ActiveAnchor | null,
  pushHeadingText: (text: string) => void,
  flushHeadingSegment: () => void,
  evaluateStandaloneFormAttr: (value: string) => void,
  pushAnchorText: (anchor: ActiveAnchor, text: string) => void
): ActiveAnchor | null {
  if (tagName === "img") {
    if (attrName === "alt" || attrName === "aria-label") {
      if (attrTarget === "heading") {
        flushHeadingSegment();
        pushHeadingText(value);
        flushHeadingSegment();
      } else if (attrTarget === "form") {
        evaluateStandaloneFormAttr(value);
      }
      if (activeAnchor) pushAnchorText(activeAnchor, ` ${value} `);
    }
    return activeAnchor;
  }

  if (tagName === "input") {
    if (attrName === "type" && value.trim().toLowerCase() === "password") {
      signals.hasPasswordInput = true;
      return activeAnchor;
    }
    if (
      (attrName === "name" || attrName === "id" || attrName === "placeholder" || attrName === "aria-label") &&
      CREDENTIAL_ATTR_VALUE_PATTERN.test(value)
    ) {
      signals.hasCredentialInput = true;
    }
    if (attrName === "placeholder" || attrName === "aria-label") {
      if (attrTarget === "heading") {
        flushHeadingSegment();
        pushHeadingText(value);
        flushHeadingSegment();
      } else if (attrTarget === "form") {
        evaluateStandaloneFormAttr(value);
      }
    }
    return activeAnchor;
  }

  const trimmed = value.length <= MAX_ANCHOR_PATH_CHARS ? value.trim() : value.slice(0, MAX_ANCHOR_PATH_CHARS).trim();
  if (!isHttpUrl(trimmed)) return activeAnchor;
  if (tagName === "form" && attrName === "action") {
    signals.hasExternalFormAction = true;
  } else if (tagName === "base" && attrName === "href") {
    signals.hasExternalBaseHref = true;
  } else if (tagName === "iframe" && attrName === "src") {
    signals.hasExternalIframe = true;
  } else if (tagName === "a" && attrName === "href") {
    const parsedUrl = parseUrlParts(trimmed);
    if (parsedUrl && !NON_PROMO_LINK_HOSTS.has(parsedUrl.host)) {
      signals.outboundAnchorCount += 1;
      return {
        host: parsedUrl.host,
        pathAndQuery: parsedUrl.pathAndQuery,
        text: "",
        hasWageringText: false,
        hasPromoText: false,
        hasAttributionText: false,
      };
    }
  }
  return activeAnchor;
}

function findRawOrRcdataEnd(
  html: string,
  startPos: number,
  tagName: string
): { contentEnd: number; nextPos: number } {
  const len = html.length;
  const closeToken = `</${tagName}`;
  let pos = startPos;
  while (pos < len) {
    const idx = html.indexOf("<", pos);
    if (idx === -1) return { contentEnd: len, nextPos: len };
    const boundaryIdx = idx + closeToken.length;
    if (
      boundaryIdx < len &&
      html.slice(idx, boundaryIdx).toLowerCase() === closeToken &&
      isRawCloseTerminator(html.charCodeAt(boundaryIdx))
    ) {
      const gt = html.indexOf(">", boundaryIdx);
      return { contentEnd: idx, nextPos: gt === -1 ? len : gt + 1 };
    }
    pos = idx + 1;
  }
  return { contentEnd: len, nextPos: len };
}

function isHttpUrl(value: string): boolean {
  const lower = value.slice(0, 8).toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameTerminator(code: number): boolean {
  return isHtmlSpace(code) || code === 47 || code === 62 || code === 60;
}

function isRawCloseTerminator(code: number): boolean {
  return isHtmlSpace(code) || code === 47 || code === 62;
}

function isHtmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isAttrNameTerminator(code: number): boolean {
  return isHtmlSpace(code) || code === 61 || code === 62 || code === 60 || code === 47;
}

function isUnquotedValueTerminator(code: number): boolean {
  return isHtmlSpace(code) || code === 62 || code === 60;
}

function hasRealMixedContent(urls: string[]): boolean {
  for (const rawUrl of urls) {
    if (!rawUrl.toLowerCase().startsWith("http://")) continue;
    const host = parseHostname(rawUrl);
    if (host && !BENIGN_HTTP_NAMESPACE_HOSTS.has(host)) {
      return true;
    }
  }
  return false;
}

function hasShortLinkUrl(urls: string[]): boolean {
  for (const rawUrl of urls) {
    const host = parseHostname(rawUrl);
    if (!host) continue;
    const bareHost = host.startsWith("www.") ? host.slice(4) : host;
    if (SHORT_LINK_HOSTS.has(bareHost)) {
      return true;
    }
  }
  return false;
}

function parseHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function parseUrlParts(rawUrl: string): { host: string; pathAndQuery: string } | null {
  try {
    const parsed = new URL(rawUrl);
    const pathAndQuery = `${parsed.pathname}${parsed.search}`.toLowerCase().slice(0, MAX_ANCHOR_PATH_CHARS);
    return { host: parsed.hostname.toLowerCase(), pathAndQuery };
  } catch {
    return null;
  }
}

function addReasonIf(reasons: RiskReason[], condition: boolean, code: string, weight: number, detail: string): void {
  if (condition) reasons.push({ code, weight, detail });
}
