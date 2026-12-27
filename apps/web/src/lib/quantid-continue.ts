/**
 * Quant ID's "Create account" sends the person here with `continue=<its interaction page>`. After
 * sign-up we go back there. Only that exact kind of page is accepted, so the parameter cannot be
 * used to send anyone elsewhere.
 */
const ISSUER_ORIGIN = process.env.NEXT_PUBLIC_QUANTID_ORIGIN || 'https://id.quantmail.in';
const INTERACTION_PATH = /^\/oidc\/interaction\/[A-Za-z0-9_-]{1,64}$/;

export function quantIdContinueUrl(search: string, issuerOrigin: string = ISSUER_ORIGIN): string | null {
  const value = new URLSearchParams(search).get('continue');
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.origin !== issuerOrigin || url.username || url.password || url.search || url.hash) return null;
  return INTERACTION_PATH.test(url.pathname) ? url.href : null;
}
