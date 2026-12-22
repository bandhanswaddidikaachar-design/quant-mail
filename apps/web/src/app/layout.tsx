import type { Metadata, Viewport } from 'next';
import './globals.css';
import '../styles/mail.css';
import '../styles/thread.css';
import '../styles/shell.css';
import '../styles/search.css';
import '../styles/compose.css';
import '../styles/settings.css';
import '../styles/auth.css';
import '../styles/calendar.css';
import '../styles/people.css';
import '../styles/files.css';
import '../styles/quanty.css';
import '../styles/nav-drawer.css';

export const metadata: Metadata = {
  metadataBase: new URL('https://quantmail.in'),
  title: 'QuantMail',
  description: 'QuantMail: fast, private email with a focused inbox, labels, snooze and phishing protection.',
  applicationName: 'QuantMail',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  appleWebApp: { title: 'QuantMail', capable: true, statusBarStyle: 'black-translucent' },
  openGraph: {
    title: 'QuantMail',
    description: 'QuantMail: fast, private email with a focused inbox, labels, snooze and phishing protection.',
    type: 'website',
    siteName: 'QuantMail',
    url: 'https://quantmail.in',
  },
  twitter: { card: 'summary', title: 'QuantMail', description: 'Private, fast email with your own @quantmail.in address.' },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#000000' },
    { media: '(prefers-color-scheme: light)', color: '#070812' },
  ],
  colorScheme: 'dark light',
  width: 'device-width',
  initialScale: 1,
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
