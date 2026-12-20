import Link from 'next/link';
import { Mail } from 'lucide-react';
import { QUANTOS_ECOSYSTEM } from '@/lib/app-shell';
import styles from './not-found.module.css';

export default function NotFound() {
  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="not-found-title">
        <div className={styles.brand}>
          <span className={styles.logo} aria-hidden>
            <Mail size={16} />
          </span>
          <span className={styles.wordmark}>QuantMail</span>
        </div>
        <p className={styles.code}>404</p>
        <h1 id="not-found-title" className={styles.title}>
          This page isn&apos;t in your mailbox
        </h1>
        <p className={styles.helper}>
          The page you were looking for doesn&apos;t exist or may have moved. Head home to sign in or create your
          @quantmail.in address.
        </p>
        <div className={styles.actions}>
          <Link href="/" className={styles.primary}>
            Go to QuantMail home
          </Link>
          <a href="mailto:support@quantmail.in?subject=QuantMail%20help" className={styles.secondary}>
            Get help
          </a>
        </div>
        <nav className={styles.ecosystem} aria-label="Quant ecosystem">
          {QUANTOS_ECOSYSTEM.map((item) => (
            <a key={item.id} href={item.href} className={styles.ecoLink}>
              {item.label}
            </a>
          ))}
        </nav>
        <p className={styles.legal}>
          <Link href="/terms">Terms</Link> <span aria-hidden>·</span> <Link href="/privacy">Privacy</Link>
        </p>
      </section>
    </main>
  );
}
