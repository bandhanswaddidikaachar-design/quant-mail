'use client';

/** Contact card shown in the right pane of the People module. */
import {
  ArrowLeft,
  Briefcase,
  Cake,
  Mail,
  MapPin,
  Pencil,
  Phone,
  Search,
  Star,
  StickyNote,
  Tag,
  Trash2,
  User,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import {
  CATEGORY_COLORS,
  primaryEmail,
  type Contact,
  type ContactAddress,
  type PeopleCategory,
} from '@/lib/api-people';
import ContactAvatar from './ContactAvatar';
import { firstDialable, phoneHref } from './people-layout';

export function categoryClass(color: string | undefined): string {
  return `cat-${(CATEGORY_COLORS as readonly string[]).includes(color ?? '') ? color : 'gray'}`;
}

function formatBirthday(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

function addressLines(address: ContactAddress): string[] {
  const cityLine = [address.city, address.region, address.postalCode].filter(Boolean).join(', ');
  return [address.street, cityLine, address.country].filter((part): part is string => Boolean(part?.trim()));
}

function safeWebsite(value: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function typeLabel(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1);
}

interface ContactDetailProps {
  contact: Contact;
  categories: PeopleCategory[];
  onBack: () => void;
  onEmail: (address: string) => void;
  onSearchMail: (address: string) => void;
  onToggleFavorite: (contact: Contact) => void;
  onEdit: (contact: Contact) => void;
  onDelete: (contact: Contact) => void;
  /**
   * Changes every time a contact is opened full-screen on a phone; focus then moves to the
   * contact's name so screen readers start at the new view. 0 (desktop split view) never moves
   * focus, so the list keeps it.
   */
  focusKey?: number;
}

export default function ContactDetail({
  contact,
  categories,
  onBack,
  onEmail,
  onSearchMail,
  onToggleFavorite,
  onEdit,
  onDelete,
  focusKey = 0,
}: ContactDetailProps) {
  const email = primaryEmail(contact);
  const call = firstDialable(contact.phones);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (focusKey > 0) headingRef.current?.focus({ preventScroll: true });
  }, [focusKey]);
  const subtitle = [contact.jobTitle, contact.company].filter(Boolean).join(', ');
  const hasWork = Boolean(contact.company || contact.jobTitle || contact.department || contact.website);
  const hasPersonal = Boolean(contact.birthday || contact.nickname);
  const hasContact = contact.emails.length + contact.phones.length + contact.addresses.length > 0;
  const website = contact.website ? safeWebsite(contact.website) : null;
  const colorOf = (name: string) => categories.find((entry) => entry.name === name)?.color;

  return (
    <article className="qp-card" aria-label={`Contact ${contact.displayName}`}>
      <div className="qp-card-nav">
        <button type="button" className="qp-icon-btn qp-back" onClick={onBack} aria-label="Back to contacts">
          <ArrowLeft size={18} />
        </button>
        <span className="qp-card-nav-title" aria-hidden="true">
          {contact.displayName}
        </span>
      </div>

      <header className="qp-card-head">
        <ContactAvatar contact={contact} size="xl" />
        <div className="qp-card-title">
          <h2 ref={headingRef} tabIndex={-1}>
            {contact.displayName}
          </h2>
          {subtitle ? <p>{subtitle}</p> : null}
          {email ? <p className="qp-card-sub">{email}</p> : null}
        </div>
      </header>

      <div className="qp-actions" role="toolbar" aria-label="Contact actions">
        <button
          type="button"
          className="qp-btn qp-primary"
          disabled={!email}
          onClick={() => email && onEmail(email)}
        >
          <Mail size={15} /> Email
        </button>
        {call ? (
          <a className="qp-btn qp-call" href={call.href} aria-label={`Call ${call.number}`}>
            <Phone size={15} aria-hidden="true" /> Call
          </a>
        ) : null}
        <button type="button" className="qp-btn" disabled={!email} onClick={() => email && onSearchMail(email)}>
          <Search size={15} /> Search mail
        </button>
        <button
          type="button"
          className={`qp-btn${contact.favorite ? ' qp-on' : ''}`}
          aria-pressed={contact.favorite}
          onClick={() => onToggleFavorite(contact)}
        >
          <Star size={15} className={contact.favorite ? 'qp-star-fill' : undefined} />
          {contact.favorite ? 'Favorited' : 'Favorite'}
        </button>
        <button type="button" className="qp-btn" onClick={() => onEdit(contact)}>
          <Pencil size={15} /> Edit
        </button>
        <button type="button" className="qp-btn qp-danger" onClick={() => onDelete(contact)}>
          <Trash2 size={15} /> Delete
        </button>
      </div>

      <div className="qp-sections">
        {hasContact ? (
          <section className="qp-section" aria-label="Contact">
            <h3>Contact</h3>
            {contact.emails.map((entry, index) => (
              <div className="qp-field" key={`e${index}`}>
                <Mail size={16} className="qp-field-ico" />
                <div>
                  <button type="button" className="qp-link" onClick={() => onEmail(entry.address)}>
                    {entry.address}
                  </button>
                  <span className="qp-field-type">{typeLabel(entry.type)}</span>
                </div>
              </div>
            ))}
            {contact.phones.map((entry, index) => {
              const href = phoneHref(entry.number);
              return (
                <div className="qp-field" key={`p${index}`}>
                  <Phone size={16} className="qp-field-ico" />
                  <div>
                    {href ? (
                      <a className="qp-link" href={href}>
                        {entry.number}
                      </a>
                    ) : (
                      <span>{entry.number}</span>
                    )}
                    <span className="qp-field-type">{typeLabel(entry.type)}</span>
                  </div>
                </div>
              );
            })}
            {contact.addresses.map((entry, index) => {
              const lines = addressLines(entry);
              if (lines.length === 0) return null;
              return (
                <div className="qp-field" key={`a${index}`}>
                  <MapPin size={16} className="qp-field-ico" />
                  <div>
                    {lines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                    <span className="qp-field-type">{typeLabel(entry.type)}</span>
                  </div>
                </div>
              );
            })}
          </section>
        ) : null}

        {hasWork ? (
          <section className="qp-section" aria-label="Work">
            <h3>Work</h3>
            {contact.company ? (
              <div className="qp-field">
                <Briefcase size={16} className="qp-field-ico" />
                <div>
                  {contact.company}
                  <span className="qp-field-type">Company</span>
                </div>
              </div>
            ) : null}
            {contact.jobTitle ? (
              <div className="qp-field">
                <span className="qp-field-ico" />
                <div>
                  {contact.jobTitle}
                  <span className="qp-field-type">Job title</span>
                </div>
              </div>
            ) : null}
            {contact.department ? (
              <div className="qp-field">
                <span className="qp-field-ico" />
                <div>
                  {contact.department}
                  <span className="qp-field-type">Department</span>
                </div>
              </div>
            ) : null}
            {contact.website ? (
              <div className="qp-field">
                <span className="qp-field-ico" />
                <div>
                  {website ? (
                    <a className="qp-link" href={website} target="_blank" rel="noopener noreferrer">
                      {contact.website}
                    </a>
                  ) : (
                    contact.website
                  )}
                  <span className="qp-field-type">Website</span>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {hasPersonal ? (
          <section className="qp-section" aria-label="Personal">
            <h3>Personal</h3>
            {contact.birthday ? (
              <div className="qp-field">
                <Cake size={16} className="qp-field-ico" />
                <div>
                  {formatBirthday(contact.birthday)}
                  <span className="qp-field-type">Birthday</span>
                </div>
              </div>
            ) : null}
            {contact.nickname ? (
              <div className="qp-field">
                <User size={16} className="qp-field-ico" />
                <div>
                  {contact.nickname}
                  <span className="qp-field-type">Nickname</span>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {contact.notes ? (
          <section className="qp-section" aria-label="Notes">
            <h3>Notes</h3>
            <div className="qp-field">
              <StickyNote size={16} className="qp-field-ico" />
              <p className="qp-notes">{contact.notes}</p>
            </div>
          </section>
        ) : null}

        {contact.categories.length > 0 ? (
          <section className="qp-section" aria-label="Categories">
            <h3>Categories</h3>
            <div className="qp-field">
              <Tag size={16} className="qp-field-ico" />
              <div className="qp-chip-row">
                {contact.categories.map((name) => (
                  <span className={`qp-cat ${categoryClass(colorOf(name))}`} key={name}>
                    <span className="qp-dot" aria-hidden="true" />
                    {name}
                  </span>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        {!hasContact && !hasWork && !hasPersonal && !contact.notes && contact.categories.length === 0 ? (
          <p className="qp-muted-note">No more details yet. Choose Edit to add some.</p>
        ) : null}
      </div>
    </article>
  );
}
