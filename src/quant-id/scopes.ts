/**
 * Plain-language names for the scopes Quant ID can actually grant: the OIDC scopes in provider.ts
 * (and the claims findAccount returns for them) and the resource scopes in config.ts. A scope
 * without an entry is shown by its raw name, never paraphrased.
 */
export interface ScopeText {
  title: string;
  detail: string;
}

const SCOPES: Readonly<Record<string, ScopeText>> = {
  openid: { title: 'Your QuantID account', detail: 'An account ID, so the app can recognise you' },
  email: { title: 'Your email address', detail: 'The address on your account, and that it is verified' },
  profile: {
    title: 'Your basic profile',
    detail: 'Name, username, profile photo, when the profile last changed, and your admin group if you have one',
  },
  offline_access: { title: 'Access while you are away', detail: 'The app can renew its access without asking you again' },
  'mail.read': { title: 'Read your mail', detail: 'QuantMail messages' },
  'mail.draft': { title: 'Save mail drafts', detail: 'Create drafts in your mailbox' },
  'calendar.read': { title: 'Read your calendar', detail: 'Your events' },
  'calendar.write': { title: 'Add calendar events', detail: 'Including invitations to other people' },
  'contacts.read': { title: 'Read your contacts', detail: 'People saved in QuantMail' },
  'mail.send': { title: 'Send mail as you', detail: 'From your QuantMail address' },
  'zing.read': { title: 'Read QuantZing', detail: 'QuantZing as your account' },
  'zing.post': { title: 'Post on QuantZing as you', detail: 'Publish from your account' },
  'git.repo': { title: 'Your QuantGit repositories', detail: 'Access to repositories as you' },
};

const CLAIM_SCOPE: Readonly<Record<string, string>> = {
  sub: 'openid',
  email: 'email',
  email_verified: 'email',
  name: 'profile',
  preferred_username: 'profile',
  picture: 'profile',
  groups: 'profile',
  updated_at: 'profile',
};

export function describeScope(scope: string): ScopeText {
  return Object.hasOwn(SCOPES, scope) ? (SCOPES[scope] as ScopeText) : { title: scope, detail: '' };
}

/** The requested scopes, plus any individually requested claim that none of them already covers. */
export function consentScopes(scopes: readonly string[], claims: readonly string[]): string[] {
  const listed = [...scopes];
  for (const claim of claims) {
    const scope = Object.hasOwn(CLAIM_SCOPE, claim) ? (CLAIM_SCOPE[claim] as string) : claim;
    if (!listed.includes(scope)) listed.push(scope);
  }
  return [...new Set(listed)];
}
