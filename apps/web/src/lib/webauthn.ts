/**
 * Browser-side WebAuthn helpers for QuantMail passkeys.
 *
 * The server speaks the WebAuthn Level 3 JSON form (base64url strings). These helpers
 * convert that JSON into the ArrayBuffer-based options `navigator.credentials` expects,
 * and serialise the resulting credentials back to JSON. No third-party library.
 */

export interface PublicKeyCredentialDescriptorJSON {
  type: 'public-key';
  id: string;
  transports?: string[];
}

export interface PublicKeyCredentialCreationOptionsJSON {
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  timeout?: number;
  excludeCredentials?: PublicKeyCredentialDescriptorJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

export interface PublicKeyCredentialRequestOptionsJSON {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: PublicKeyCredentialDescriptorJSON[];
}

export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
}

/* ------------------------------------------------------------------ */
/* base64url                                                           */
/* ------------------------------------------------------------------ */

export function bufferToBase64url(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] as number);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlToBuffer(value: string): ArrayBuffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new TypeError('Invalid base64url value');
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/* ------------------------------------------------------------------ */
/* Feature detection                                                   */
/* ------------------------------------------------------------------ */

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator !== 'undefined' &&
    !!navigator.credentials
  );
}

/** True when the browser can offer passkeys in the username field's autofill menu. */
export async function isConditionalMediationAvailable(): Promise<boolean> {
  if (!isPasskeySupported()) return false;
  const pkc = window.PublicKeyCredential as unknown as { isConditionalMediationAvailable?: () => Promise<boolean> };
  if (typeof pkc.isConditionalMediationAvailable !== 'function') return false;
  try {
    return await pkc.isConditionalMediationAvailable();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* JSON -> native options                                              */
/* ------------------------------------------------------------------ */

function toDescriptor(d: PublicKeyCredentialDescriptorJSON): PublicKeyCredentialDescriptor {
  return {
    type: 'public-key',
    id: base64urlToBuffer(d.id),
    ...(d.transports ? { transports: d.transports as AuthenticatorTransport[] } : {}),
  };
}

export function toCreationOptions(json: PublicKeyCredentialCreationOptionsJSON): PublicKeyCredentialCreationOptions {
  return {
    rp: json.rp,
    user: { id: base64urlToBuffer(json.user.id), name: json.user.name, displayName: json.user.displayName },
    challenge: base64urlToBuffer(json.challenge),
    pubKeyCredParams: json.pubKeyCredParams,
    timeout: json.timeout,
    excludeCredentials: (json.excludeCredentials ?? []).map(toDescriptor),
    authenticatorSelection: json.authenticatorSelection,
    attestation: json.attestation ?? 'none',
  };
}

export function toRequestOptions(json: PublicKeyCredentialRequestOptionsJSON): PublicKeyCredentialRequestOptions {
  return {
    challenge: base64urlToBuffer(json.challenge),
    rpId: json.rpId,
    timeout: json.timeout,
    userVerification: json.userVerification ?? 'required',
    allowCredentials: (json.allowCredentials ?? []).map(toDescriptor),
  };
}

/* ------------------------------------------------------------------ */
/* Native credential -> JSON                                           */
/* ------------------------------------------------------------------ */

function extensionResults(credential: PublicKeyCredential): Record<string, unknown> {
  try {
    return (credential.getClientExtensionResults?.() ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function serializeRegistration(credential: PublicKeyCredential): RegistrationResponseJSON {
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports =
    typeof response.getTransports === 'function' ? response.getTransports().filter((t) => typeof t === 'string') : undefined;
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      attestationObject: bufferToBase64url(response.attestationObject),
      ...(transports && transports.length ? { transports } : {}),
    },
    clientExtensionResults: extensionResults(credential),
    ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
  };
}

export function serializeAssertion(credential: PublicKeyCredential): AuthenticationResponseJSON {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: bufferToBase64url(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: bufferToBase64url(response.clientDataJSON),
      authenticatorData: bufferToBase64url(response.authenticatorData),
      signature: bufferToBase64url(response.signature),
      ...(response.userHandle && response.userHandle.byteLength > 0
        ? { userHandle: bufferToBase64url(response.userHandle) }
        : {}),
    },
    clientExtensionResults: extensionResults(credential),
    ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Ceremonies                                                          */
/* ------------------------------------------------------------------ */

/** True for the errors a browser raises when the user closes or ignores the passkey sheet. */
export function isPasskeyCancelled(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError');
}

/** Creates a passkey. Throws on failure; a cancelled sheet throws a DOMException (see isPasskeyCancelled). */
export async function createPasskey(json: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON> {
  const credential = (await navigator.credentials.create({ publicKey: toCreationOptions(json) })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('No passkey was created', 'NotAllowedError');
  return serializeRegistration(credential);
}

/**
 * Asks for a passkey assertion. Returns null when the user cancels or the request is aborted.
 * `conditional` uses autofill mediation (the username field needs autocomplete="username webauthn").
 */
export async function getPasskey(
  json: PublicKeyCredentialRequestOptionsJSON,
  options: { conditional?: boolean; signal?: AbortSignal } = {},
): Promise<AuthenticationResponseJSON | null> {
  try {
    const credential = (await navigator.credentials.get({
      publicKey: toRequestOptions(json),
      ...(options.conditional ? { mediation: 'conditional' as CredentialMediationRequirement } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })) as PublicKeyCredential | null;
    return credential ? serializeAssertion(credential) : null;
  } catch (err) {
    if (isPasskeyCancelled(err)) return null;
    throw err;
  }
}
