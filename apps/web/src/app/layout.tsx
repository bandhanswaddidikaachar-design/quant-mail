import type { Metadata, Viewport } from 'next';
import './globals.css';
import '../styles/mail.css';
import '../styles/thread.css';
import '../styles/shell.css';
import '../styles/compose.css';
import '../styles/settings.css';
import '../styles/auth.css';
import '../styles/calendar.css';
import '../styles/people.css';
import '../styles/files.css';

export const metadata: Metadata = {
  title: 'QuantMail',
  description: 'QuantMail: fast, private email with a focused inbox, labels, snooze and phishing protection.',
  applicationName: 'QuantMail',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#0B0D12' },
    { media: '(prefers-color-scheme: light)', color: '#0B0D12' },
  ],
  colorScheme: 'dark light',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
};

/**
 * Applies the cached theme/contrast before first paint to avoid a flash.
 * Obsidian Dark is QuantMail's flagship default unless the user explicitly sets 'light'.
 */
const THEME_BOOTSTRAP = `(function(){try{var p=JSON.parse(localStorage.getItem('quantmail.themePrefs')||'{}');var r=document.documentElement;var t=p.theme;if(t==='light'||t==='dark'){r.setAttribute('data-theme',t);}if(p.highContrast){r.setAttribute('data-contrast','high');}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
