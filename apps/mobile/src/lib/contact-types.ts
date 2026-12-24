/** Data contracts shared by the native API and platform-independent presentation rules. */
export type EmailType = 'work' | 'home' | 'other';
export type PhoneType = 'mobile' | 'work' | 'home' | 'other';

export interface ContactEmail {
  type: EmailType;
  address: string;
}
export interface ContactPhone {
  type: PhoneType;
  number: string;
}
export interface ContactAddress {
  type: EmailType;
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}
