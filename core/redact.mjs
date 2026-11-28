// Credential and token redaction before persisting logs, state, or error snippets.

const REDACT_PATTERNS = [
  // Authorization headers & Bearer / OAuth / Google client secrets
  [/(\bBearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[REDACTED]'],
  [/\bya29\.[A-Za-z0-9._-]{16,}/g, '[REDACTED_GOOGLE_OAUTH]'],
  [/\b1\/\/[A-Za-z0-9._-]{16,}/g, '[REDACTED_REFRESH_TOKEN]'],
  [/\bGOCSPX-[A-Za-z0-9_-]{12,}/g, '[REDACTED_GOOGLE_CLIENT_SECRET]'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GOOGLE_API_KEY]'],
  // Common provider tokens
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_PAT]'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, '[REDACTED_SECRET_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  // Cookie / Set-Cookie: structured quoted key-value first, then full HTTP header line (supports RFC 6265 quoted cookie values)
  [/((?:['"])(?:set-)?cookie(?:['"])\s*:\s*['"])([^'"]+)(['"])/gi, '$1[REDACTED]$3'],
  [/((?:^|[\r\n])\s*(?:set-)?cookie\s*[:=]\s*)([^\r\n]+)/gi, '$1[REDACTED]'],
  [/(\b(?:set-)?cookie\s*[:=]\s*)([^}\r\n]+)/gi, '$1[REDACTED]'],
  // Sensitive HTTP headers (supports optional quotes around key and value, Python dict & HTTP formats)
  [/((?:['"]?(?:x-goog-colab-token|x-colab-runtime-proxy-token|x-codeium-csrf-token|authorization)['"]?)\s*[:=]\s*['"]?)([^\s"',;}{]+)/gi, '$1[REDACTED]'],
  // JSON or Python single/double-quoted key-value secret fields
  [/((?:['"])(?:access_token|accessToken|refresh_token|refreshToken|id_token|idToken|client_secret|clientSecret|token|proxy_token|proxyToken|xsrf|xsrf_token|xsrfToken|authorization|password|secret|api_key|apiKey)(?:['"])\s*:\s*['"])([^'"]{4,})(['"])/gi, '$1[REDACTED]$3'],
  // Unquoted key=value secret assignments
  [/(\b(?:access_token|accessToken|refresh_token|refreshToken|client_secret|clientSecret|proxy_token|proxyToken|xsrf_token|xsrfToken|xsrf|api_key|apiKey)\s*=\s*['"]?)([^\s"'&;,}{]+)/gi, '$1[REDACTED]'],
  // Query string secrets
  [/([?&](?:token|access_token|refresh_token|key|api_key|auth|sig|signature|code)=)([^&\s"']+)/gi, '$1[REDACTED]'],
  // Generic JWT
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
];

export function redactText(input, maxLen = 2000) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : String(input);
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (Number.isFinite(maxLen) && maxLen > 0 && text.length > maxLen) {
    return text.slice(0, maxLen) + '...[truncated]';
  }
  return text;
}

const SENSITIVE_KEY_RE =
  /^(?:token|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|client_secret|clientSecret|proxy_token|proxyToken|xsrf|xsrf_token|xsrfToken|password|secret|api_key|apiKey|authorization|cookie|set_cookie|setCookie)$/i;

export function redactObject(value, depth = 0) {
  if (depth > 8) return '[max-depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, 1000);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactObject(val, depth + 1);
    }
  }
  return out;
}
