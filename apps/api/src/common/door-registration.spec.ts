import {
  DOOR_PLACEHOLDER_DOMAIN,
  MAX_DOOR_LOCATIONS,
  MAX_LOCATION_LENGTH,
  generateDoorTicketCode,
  isPlaceholderEmail,
  makePlaceholderEmail,
  normalizeLocations,
  normalizePhone,
  parseDoorLocations,
  phoneLookupVariants,
  resolveLocation,
  visibleEmail,
} from './door-registration';

describe('normalizePhone', () => {
  it('treats every common way of typing the same Nigerian number as one key', () => {
    const forms = [
      '0803 123 4567',
      '08031234567',
      '+234 803 123 4567',
      '+2348031234567',
      '2348031234567',
      '(0803) 123-4567',
      '8031234567',
      '0803.123.4567',
      '  0803 123 4567  ',
    ];
    for (const f of forms) expect(normalizePhone(f)).toBe('+2348031234567');
  });

  it('reads 00 as the international prefix', () => {
    expect(normalizePhone('0044 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
  });

  it('accepts a Lagos landline written with the leading 0', () => {
    expect(normalizePhone('01 234 5678')).toBe('+23412345678');
  });

  it('rejects things that cannot be a phone number', () => {
    for (const bad of ['abc', '12345', '0803', '', '   ', '+0803123456', '08031234567890123', '080-ABC-4567']) {
      expect(normalizePhone(bad)).toBeNull();
    }
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
});

describe('phoneLookupVariants', () => {
  it('covers each way a Nigerian number may be stored', () => {
    const v = phoneLookupVariants('+2348031234567');
    expect(v).toEqual(
      expect.arrayContaining(['+2348031234567', '2348031234567', '08031234567', '8031234567']),
    );
    expect(v).toHaveLength(4);
  });

  it('keeps just the two forms for a non-Nigerian number', () => {
    expect(phoneLookupVariants('+442079460958').sort()).toEqual(['+442079460958', '442079460958'].sort());
  });
});

describe('placeholder email', () => {
  it('recognises placeholder addresses only on the reserved domain', () => {
    expect(isPlaceholderEmail(`door-abc@${DOOR_PLACEHOLDER_DOMAIN}`)).toBe(true);
    expect(isPlaceholderEmail(' Door-ABC@DOOR.ORKORA.INVALID ')).toBe(true);
    expect(isPlaceholderEmail('ada@gmail.com')).toBe(false);
    expect(isPlaceholderEmail('ada@notdoor.orkora.invalid')).toBe(false);
    expect(isPlaceholderEmail('door.orkora.invalid')).toBe(false);
    expect(isPlaceholderEmail(null)).toBe(false);
    expect(isPlaceholderEmail(undefined)).toBe(false);
  });

  it('generates unique, well-formed placeholders that the check recognises', () => {
    const a = makePlaceholderEmail();
    const b = makePlaceholderEmail();
    expect(a).toMatch(/^door-[0-9a-f]{20}@door\.orkora\.invalid$/);
    expect(a).not.toBe(b);
    expect(isPlaceholderEmail(a)).toBe(true);
  });

  it('shows a blank for a placeholder and the address for a real one', () => {
    expect(visibleEmail(makePlaceholderEmail())).toBe('');
    expect(visibleEmail('ada@gmail.com')).toBe('ada@gmail.com');
    expect(visibleEmail(null)).toBe('');
    expect(visibleEmail(undefined)).toBe('');
  });
});

describe('locations', () => {
  it('reads stored JSON defensively', () => {
    expect(parseDoorLocations(['A', ' B  c ', '', 3, null])).toEqual(['A', 'B c']);
    expect(parseDoorLocations('nope')).toEqual([]);
    expect(parseDoorLocations(null)).toEqual([]);
  });

  it('tidies, drops blanks and removes case-insensitive duplicates, first spelling wins', () => {
    const r = normalizeLocations([' Ikeja  Centre ', 'ikeja centre', 'Yaba', '', '   ']);
    expect(r).toEqual({ ok: true, locations: ['Ikeja Centre', 'Yaba'] });
  });

  it('rejects bad input from an organizer', () => {
    expect(normalizeLocations('x').ok).toBe(false);
    expect(normalizeLocations([1]).ok).toBe(false);
    expect(normalizeLocations(['x'.repeat(MAX_LOCATION_LENGTH + 1)]).ok).toBe(false);
    const tooMany = Array.from({ length: MAX_DOOR_LOCATIONS + 1 }, (_, i) => `Site ${i}`);
    expect(normalizeLocations(tooMany).ok).toBe(false);
    const exactly = Array.from({ length: MAX_DOOR_LOCATIONS }, (_, i) => `Site ${i}`);
    expect(normalizeLocations(exactly).ok).toBe(true);
  });

  it('stores the configured spelling when the event has a list', () => {
    const configured = ['Ikeja Centre', 'Yaba'];
    expect(resolveLocation('ikeja   centre', configured)).toBe('Ikeja Centre');
    expect(resolveLocation('YABA', configured)).toBe('Yaba');
    expect(resolveLocation('Lekki', configured)).toBeNull();
  });

  it('accepts free text when the event has no list, within limits', () => {
    expect(resolveLocation('  Anywhere  ', [])).toBe('Anywhere');
    expect(resolveLocation('', [])).toBeNull();
    expect(resolveLocation(undefined, [])).toBeNull();
    expect(resolveLocation(42, [])).toBeNull();
    expect(resolveLocation('x'.repeat(MAX_LOCATION_LENGTH + 1), [])).toBeNull();
  });
});

describe('generateDoorTicketCode', () => {
  it('makes 10 unambiguous characters, never 0 O 1 I L', () => {
    for (let i = 0; i < 200; i++) {
      expect(generateDoorTicketCode()).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
    }
  });

  it('does not repeat across a large batch', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(generateDoorTicketCode());
    expect(seen.size).toBe(500);
  });
});
