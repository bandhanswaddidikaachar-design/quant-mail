/**
 * QuantMail Mobile - QuantID OIDC Authorization Code + PKCE (S256) sign-in (S1-04 / ADR-025).
 *
 * Uses the system browser (ASWebAuthenticationSession on iOS, Custom Tabs on Android) via
 * expo-auth-session so credentials never enter an embedded WebView and sessions are shared
 * across QuantOS native apps. The single-use authorization code + PKCE verifier + nonce are
 * redeemed server-side at POST /v1/auth/quantid/session, which verifies the ES256 ID token
 * and issues a standard QuantMail session.
 */

import * as AuthSession from 'expo-auth-session';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { apiClient, type AuthSessionResponse } from './api-client';

WebBrowser.maybeCompleteAuthSession();

export const QUANT_ID_MOBILE_CLIENT_ID = 'quantmail-mobile';
export const QUANT_ID_MOBILE_REDIRECT_URI = 'quantmail://auth/callback';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL_ALPHABET[(triple >> 18) & 0x3f];
    out += BASE64URL_ALPHABET[(triple >> 12) & 0x3f];
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[(triple >> 6) & 0x3f];
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[triple & 0x3f];
  }
  return out;
}

async function generateNonce(): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(24);
  return bytesToBase64Url(bytes);
}

export type QuantIdSignInResult =
  | { status: 'signed_in'; session: AuthSessionResponse }
  | { status: 'cancelled' };

/**
 * Runs the native QuantID OIDC PKCE (S256) flow and stores the resulting QuantMail session.
 */
export async function signInWithQuantId(): Promise<QuantIdSignInResult> {
  const baseUrl = (await apiClient.getBaseUrl()).replace(/\/+$/, '');
  const issuer = `${baseUrl}/oidc`;
  const redirectUri = AuthSession.makeRedirectUri({
    scheme: 'quantmail',
    path: 'auth/callback',
    native: QUANT_ID_MOBILE_REDIRECT_URI,
  });

  const discovery = await AuthSession.fetchDiscoveryAsync(issuer);
  const nonce = await generateNonce();

  const request = new AuthSession.AuthRequest({
    clientId: QUANT_ID_MOBILE_CLIENT_ID,
    // offline_access requests a refresh token so the QuantID session lasts 30 days.
    scopes: ['openid', 'offline_access', 'email', 'profile'],
    redirectUri,
    responseType: AuthSession.ResponseType.Code,
    usePKCE: true,
    codeChallengeMethod: AuthSession.CodeChallengeMethod.S256,
    extraParams: { nonce },
  });

  await request.makeAuthUrlAsync(discovery);
  if (!request.codeVerifier) {
    throw new Error('Could not initialize PKCE verifier for QuantID.');
  }

  const result = await request.promptAsync(discovery);
  if (result.type === 'cancel' || result.type === 'dismiss') {
    return { status: 'cancelled' };
  }
  if (result.type === 'error') {
    const desc = result.params?.error_description || result.error?.message || 'QuantID sign-in failed.';
    throw new Error(desc);
  }
  if (result.type !== 'success') {
    throw new Error('QuantID sign-in did not complete.');
  }

  const code = result.params?.code;
  const returnedState = result.params?.state;
  if (!code || (request.state && returnedState !== request.state)) {
    throw new Error('QuantID returned an invalid authorization response.');
  }

  const session = await apiClient.exchangeQuantIdCode({
    code,
    codeVerifier: request.codeVerifier,
    redirectUri,
    nonce,
  });
  return { status: 'signed_in', session };
}
