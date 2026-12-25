import type { Metadata } from 'next';
import LegalDraftPage from '@/components/legal/LegalDraftPage';

export const metadata: Metadata = {
  title: 'Privacy Policy · QuantMail',
  description: 'QuantMail Privacy Policy (draft, pending legal review).',
  robots: { index: false, follow: false },
};

export default function PrivacyPage() {
  return <LegalDraftPage title="Privacy Policy" documentName="Privacy Policy" />;
}
