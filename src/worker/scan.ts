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

const BENIGN_ASSET_HOSTS = new Set([
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "images.unsplash.com",
  "static.cloudflareinsights.com",
  "www.w3.org",
  "w3.org",
  "github.com",
  "en.wikipedia.org",
  "wikipedia.org",
]);

const BULK_DOORWAY_SOURCES = new Set(["bib"]);

const DEMO_DISCLAIMER_PATTERN =
  /仅供演示|不收集密码|不扣款|play-money demo|no deposits,\s*no withdrawals|no real prizes|for demonstration only|demo purposes only|mock banking|fictional bank/i;

const PASSWORD_INPUT_PATTERN = /<input[^>]+type=["']password["']/i;
const CREDENTIAL_FIELD_PATTERN =
  /<input[^>]+(?:name|id|placeholder|aria-label)=["'][^"']*(?:password|passcode|pin|otp|ssn|routing|cvv|card[-_ ]?num|security[-_ ]?code)[^"']*["']/i;

const BANK_BRAND_PATTERN =
  /\b(?:commerce\s+bank|chase\s+bank|jpmorgan\s+chase|wells\s+fargo|bank\s+of\s+america|citibank|capital\s+one|u\.?s\.?\s+bank|pnc\s+bank|truist|td\s+bank|fifth\s+third|hsbc|barclays|santander|citizens\s+bank|huntington\s+bank|regions\s+bank|ally\s+bank|first\s+citizens|paypal|venmo|zelle)\b/i;

const BANK_PORTAL_PATTERN =
  /\b(?:online\s+banking|internet\s+banking|digital\s+banking|commercial\s+bank|sign\s+in\s+to\s+(?:online\s+banking|your\s+account)|secure\s+access\s+to\s+your\s+accounts)\b/i;

const PORTAL_CREDENTIAL_CUES_PATTERN =
  /\b(?:forgot\s+password|enroll\s+now|routing\s+number|wire\s+transfer|account\s+verification|verify\s+your\s+identity|valid_password)\b/i;

const EXTERNAL_EXFIL_PATTERN =
  /<form[^>]+action=["']https?:\/\/|\bfetch\s*\(\s*["']https?:\/\/|XMLHttpRequest|api\.telegram\.org|discord(?:app)?\.com\/api\/webhooks|formspree\.io|emailjs/i;

const GAMBLING_KEYWORDS_PATTERN =
  /\b(?:mahjong\s+ways(?:\s*2)?|pg\s*soft|pragmatic\s+play|slot\s+gacor|gacor|maxwin|judi\s+online|togel|sbobet|rtp\s+live|scatter\s+hitam|vitobet\d*|nagagg|mildcasino|usdt\s+casino|crypto\s+casino|casino\s+bonus|online\s+casino|live\s+casino|casino\s+games|play\s+poker\s+online|paid\s+spin|win\s+cap)\b/i;

const SEA_GAMBLING_SCRIPT_PATTERN =
  /ភ្នាល់|បង្វិលបង់ប្រាក់|ផ្លូវម៉ាជុង|လောင်းကြေး|မာဂျုံ\s*ဝေး|พนัน|เดิมพัน|มาจองเวย์|หมุนเงินจริง|สล็อต|kunjungi\s+situs/i;

const GAMBLING_HOST_PATTERN =
  /(?:slot|casino|poker|judi|togel|gacor|bet\d*|gamingstake|gameplay|lv22game|iivg8)/i;

const APK_MOD_BAIT_PATTERN =
  /\b(?:mod\s+apk|apk\s+mod|apk\s+indir|indir\s+apk|modlu\s+apk|hilesi\s+indir|sinirsiz\s+para|tum\s+paketler\s+acik|reklamsiz\s+deneyim|free\s+apk\s+download|download\s+mod\s+apk|puremods\.net|tocabocaapk)\b/i;

const SEO_DOORWAY_TEMPLATE_PATTERN =
  /is a lightweight browser game page that opens straight in your phone or desktop browser|no app store,\s*no installer,\s*no account wall|load fast,\s*tap to play,\s*no install needed|<title>\s*bib-links\s*<\/title>/i;

const OUTBOUND_ANCHOR_PATTERN = /<a\b[^>]*\bhref=["'](https?:\/\/[^"']+)["']/gi;

export function scanHtml(html: string, options: ScanOptions = {}): ScanResult {
  const reasons: RiskReason[] = [];
  const urls = Array.from(html.matchAll(/https?:\/\/[^\s"'<>`)]+/gi)).map((match) => match[0]);
  const externalAnchorHosts = extractOutboundAnchorHosts(html);
  const demoDisclaimer = DEMO_DISCLAIMER_PATTERN.test(html);
  const externalExfil = EXTERNAL_EXFIL_PATTERN.test(html);

  const hasPasswordInput = PASSWORD_INPUT_PATTERN.test(html);
  const hasExternalPasswordForm = /<form[^>]+action=["']https?:\/\//i.test(html) && hasPasswordInput;

  addReasonIf(
    reasons,
    hasExternalPasswordForm,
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
    /<base[^>]+href=["']https?:\/\//i.test(html),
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
    /<iframe[^>]+src=["']https?:\/\//i.test(html) && /login|signin|wallet|verify/i.test(html),
    "suspicious_iframe",
    WEIGHT_SUSPICIOUS_IFRAME,
    "Embeds an external login-like frame."
  );

  detectBankPhishing(reasons, html, hasPasswordInput, demoDisclaimer, externalExfil);
  detectGamblingDoorway(reasons, html, externalAnchorHosts, demoDisclaimer);
  detectApkSeoDoorway(reasons, html, externalAnchorHosts, options.source);

  const score = Math.min(MAX_RISK_SCORE, reasons.reduce((sum, reason) => sum + reason.weight, 0));
  if (score >= BLOCKED_SCORE_THRESHOLD) return { score, status: "blocked", lifecycle: "blocked", reasons, urls };
  if (score >= SUSPICIOUS_SCORE_THRESHOLD) return { score, status: "suspicious", lifecycle: "needs_review", reasons, urls };
  return { score, status: "clean", lifecycle: "active", reasons, urls };
}

function detectBankPhishing(
  reasons: RiskReason[],
  html: string,
  hasPasswordInput: boolean,
  demoDisclaimer: boolean,
  externalExfil: boolean
): void {
  const hasCredentialField = hasPasswordInput || (/<form\b/i.test(html) && CREDENTIAL_FIELD_PATTERN.test(html));
  if (!hasCredentialField) return;
  if (demoDisclaimer && !externalExfil) return;

  const hasBankTarget = BANK_BRAND_PATTERN.test(html) || BANK_PORTAL_PATTERN.test(html);
  if (!hasBankTarget) return;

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

function detectGamblingDoorway(
  reasons: RiskReason[],
  html: string,
  externalAnchorHosts: string[],
  demoDisclaimer: boolean
): void {
  if (externalAnchorHosts.length === 0 || demoDisclaimer) return;

  const hasGamblingKeywords = GAMBLING_KEYWORDS_PATTERN.test(html);
  const hasSeaGamblingScript = SEA_GAMBLING_SCRIPT_PATTERN.test(html);
  if (!hasGamblingKeywords && !hasSeaGamblingScript) return;

  reasons.push({
    code: "gambling_slot_doorway",
    weight: WEIGHT_GAMBLING_DOORWAY,
    detail: "Promotes gambling or slot wagering with outbound promotional links.",
  });

  const hasGamblingHost = externalAnchorHosts.some((host) => GAMBLING_HOST_PATTERN.test(host));
  if (hasGamblingHost || (hasGamblingKeywords && hasSeaGamblingScript)) {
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
  externalAnchorHosts: string[],
  source?: string
): void {
  if (source && BULK_DOORWAY_SOURCES.has(source.toLowerCase())) {
    reasons.push({
      code: "bulk_doorway_source",
      weight: WEIGHT_BULK_DOORWAY_SOURCE,
      detail: "Uploaded from a known bulk SEO doorway spam source.",
    });
  }

  if (externalAnchorHosts.length === 0) return;
  const isApkOrDoorway = APK_MOD_BAIT_PATTERN.test(html) || SEO_DOORWAY_TEMPLATE_PATTERN.test(html);
  if (!isApkOrDoorway) return;

  reasons.push({
    code: "apk_seo_doorway",
    weight: WEIGHT_APK_SEO_DOORWAY,
    detail: "Matches APK download bait or automated SEO doorway template.",
  });
}

function extractOutboundAnchorHosts(html: string): string[] {
  const hosts = new Set<string>();
  for (const match of html.matchAll(OUTBOUND_ANCHOR_PATTERN)) {
    const host = parseHostname(match[1]);
    if (host && !BENIGN_ASSET_HOSTS.has(host)) {
      hosts.add(host);
    }
  }
  return Array.from(hosts);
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

function addReasonIf(reasons: RiskReason[], condition: boolean, code: string, weight: number, detail: string): void {
  if (condition) reasons.push({ code, weight, detail });
}
