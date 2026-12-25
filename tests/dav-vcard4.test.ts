import { describe, expect, it } from 'vitest';
import {
  PeopleStore,
  contactToVcard,
  contactToVcard4,
  contactToVcardVersion,
  parseVcard4,
} from '../src/people-engine.js';

const NOW = new Date('2027-03-01T08:00:00.000Z');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)]);
const PNG_DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`;

describe('vCard 4.0 codec in people-engine', () => {
  it('serializes a contact to RFC 6350 vCard 4.0 and round-trips through parseVcard4', () => {
    const store = new PeopleStore({ dbPath: ':memory:', now: () => NOW });
    try {
      const created = store.create('alice', {
        givenName: 'Ada',
        surname: 'Lovelace',
        nickname: 'Countess',
        company: 'Analytical Engines',
        department: 'R&D',
        jobTitle: 'Chief Mathematician',
        emails: [
          { type: 'work', address: 'ada@engines.example' },
          { type: 'home', address: 'ada.home@example.com' },
        ],
        phones: [
          { type: 'mobile', number: '+44-20-7946-0958' },
          { type: 'work', number: '+44 20 7946 0001 x12' },
        ],
        addresses: [
          {
            type: 'work',
            street: '12 St James Square',
            city: 'London',
            region: 'Greater London',
            postalCode: 'SW1Y 4LB',
            country: 'UK',
          },
        ],
        birthday: '1815-12-10',
        website: 'https://engines.example/ada',
        notes: 'First programmer;\nwrites algorithms, fast.',
        categories: ['VIP', 'Engineering'],
        favorite: true,
      });

      const v4 = contactToVcard4(created);
      expect(v4).toContain('BEGIN:VCARD\r\n');
      expect(v4).toContain('VERSION:4.0\r\n');
      expect(v4).toContain('KIND:individual\r\n');
      expect(v4).toContain(`UID:urn:uuid:${created.id}\r\n`);
      expect(v4).toContain('EMAIL;TYPE=work:ada@engines.example\r\n');
      expect(v4).toContain('TEL;VALUE=uri;TYPE="cell":tel:+44-20-7946-0958\r\n');
      expect(v4).toContain('TEL;TYPE="work,voice":+44 20 7946 0001 x12\r\n');
      expect(v4).toContain('BDAY:18151210\r\n');
      expect(v4).toContain('REV:20270301T080000Z\r\n');
      expect(v4).toContain('END:VCARD\r\n');

      // Existing vCard 3.0 export remains untouched
      const v3 = contactToVcard(created);
      expect(v3).toContain('VERSION:3.0\r\n');
      expect(v3).toContain('EMAIL;TYPE=INTERNET,WORK:ada@engines.example\r\n');

      const parsed = parseVcard4(v4);
      expect(parsed).toHaveLength(1);
      const card = parsed[0]!;
      expect(card.version).toBe('4.0');
      expect(card.uid).toBe(created.id);

      const recreated = store.create('bob', card.fields);
      expect(recreated.displayName).toBe('Ada Lovelace');
      expect(recreated.givenName).toBe('Ada');
      expect(recreated.surname).toBe('Lovelace');
      expect(recreated.nickname).toBe('Countess');
      expect(recreated.company).toBe('Analytical Engines');
      expect(recreated.department).toBe('R&D');
      expect(recreated.jobTitle).toBe('Chief Mathematician');
      expect(recreated.emails).toEqual(created.emails);
      expect(recreated.phones).toEqual(created.phones);
      expect(recreated.addresses).toEqual(created.addresses);
      expect(recreated.birthday).toBe('1815-12-10');
      expect(recreated.website).toBe('https://engines.example/ada');
      expect(recreated.notes).toBe('First programmer;\nwrites algorithms, fast.');
      expect(recreated.categories).toEqual(['VIP', 'Engineering']);
      expect(recreated.favorite).toBe(true);
    } finally {
      store.close();
    }
  });

  it('parses vCard 4.0 inline data-URI photos and vCard 3.0 base64 photos', () => {
    const v4 = [
      'BEGIN:VCARD',
      'VERSION:4.0',
      'UID:urn:uuid:11111111-2222-3333-4444-555555555555',
      'FN:Grace Hopper',
      'EMAIL;TYPE=work:mailto:grace@navy.example',
      'TEL;VALUE=uri;TYPE="work,voice":tel:+1-555-0199',
      `PHOTO:${PNG_DATA_URL}`,
      'END:VCARD',
      '',
    ].join('\r\n');

    const parsed4 = parseVcard4(v4);
    expect(parsed4).toHaveLength(1);
    expect(parsed4[0]!.version).toBe('4.0');
    expect(parsed4[0]!.uid).toBe('11111111-2222-3333-4444-555555555555');
    expect(parsed4[0]!.photoDataUrl).toBe(PNG_DATA_URL);
    expect(parsed4[0]!.fields.emails).toEqual([{ type: 'work', address: 'grace@navy.example' }]);
    expect(parsed4[0]!.fields.phones).toEqual([{ type: 'work', number: '+1-555-0199' }]);

    const v3 = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'UID:legacy-card-9',
      'FN:Alan Turing',
      `PHOTO;ENCODING=b;TYPE=PNG:${PNG.toString('base64')}`,
      'END:VCARD',
      '',
    ].join('\r\n');

    const parsed3 = parseVcard4(v3);
    expect(parsed3).toHaveLength(1);
    expect(parsed3[0]!.version).toBe('3.0');
    expect(parsed3[0]!.uid).toBe('legacy-card-9');
    expect(parsed3[0]!.photoDataUrl).toBe(PNG_DATA_URL);
  });

  it('supports version selection and UID overrides via contactToVcardVersion', () => {
    const store = new PeopleStore({ dbPath: ':memory:', now: () => NOW });
    try {
      const c = store.create('alice', { displayName: 'Linus Torvalds', emails: [{ type: 'work', address: 'linus@kernel.example' }] });
      const v3 = contactToVcardVersion(c, '3.0', 'client-custom-uid');
      expect(v3).toContain('VERSION:3.0\r\n');
      expect(v3).toContain('UID:client-custom-uid\r\n');

      const v4 = contactToVcardVersion(c, '4.0', 'client-custom-uid');
      expect(v4).toContain('VERSION:4.0\r\n');
      expect(v4).toContain('UID:client-custom-uid\r\n');
    } finally {
      store.close();
    }
  });
});
