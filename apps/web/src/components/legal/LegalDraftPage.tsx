import Link from 'next/link';
import styles from './legal-draft.module.css';

interface LegalDraftPageProps {
  title: string;
  /** Short name of the document, used in the body copy. */
  documentName: string;
}

/**
 * Placeholder for a legal page. It states only that the document is a draft pending legal review.
 * It does not state any terms, rights or data practices.
 */
export default function LegalDraftPage({ title, documentName }: LegalDraftPageProps) {
  return (
    <main className={styles.page}>
      <article className={styles.card} aria-labelledby="legal-title">
        <p className={styles.badge}>Draft</p>
        <h1 id="legal-title" className={styles.title}>
          {title}
        </h1>
        <p>
          This {documentName} is a draft. It is pending legal review and has not been published. Until the reviewed
          text is available here, this page does not set out any terms, rights or data practices.
        </p>
        <p>
          Questions? Contact <a href="mailto:support@quantmail.in">support@quantmail.in</a>.
        </p>
        <p className={styles.back}>
          <Link href="/">Back to QuantMail</Link>
        </p>
      </article>
    </main>
  );
}
