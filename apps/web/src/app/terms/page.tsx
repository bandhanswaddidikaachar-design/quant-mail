import type { Metadata } from 'next';
import LegalDraftPage from '@/components/legal/LegalDraftPage';

export const metadata: Metadata = {
  title: 'Terms of Service · QuantMail',
  description: 'QuantMail Terms of Service (draft, pending legal review).',
  robots: { index: false, follow: false },
};

export default function TermsPage() {
  return <LegalDraftPage title="Terms of Service" documentName="Terms of Service" />;
}
