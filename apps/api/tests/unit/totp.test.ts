// TOTP (ADR-0024, section 3) : vecteurs de l'annexe D de la RFC 4226, de l'annexe B de la RFC 6238 et
// de la RFC 4648 ; compteur sur 8 octets, zéros à gauche, fenêtre, comparaison sans sortie anticipée,
// URI `otpauth://` encodée en pourcentage.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  TOTP_SECRET_BYTES,
  base32Encode,
  formatTotpSecret,
  generateTotpSecret,
  hotp,
  matchTotp,
  otpauthUri,
  totpStep,
} from '../../src/auth/totp.js';

/** Secret public des RFC 4226 et 6238. */
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('HOTP (RFC 4226, annexe D)', () => {
  it.each([
    [0, '755224'],
    [1, '287082'],
    [2, '359152'],
    [3, '969429'],
    [4, '338314'],
    [5, '254676'],
    [6, '287922'],
    [7, '162583'],
    [8, '399871'],
    [9, '520489'],
  ])('compteur %i : %s', (counter, code) => {
    expect(hotp(RFC_SECRET, counter)).toBe(code);
  });

  it('code le compteur sur 8 octets gros-boutistes, au-delà de 32 bits compris', () => {
    const counter = 2 ** 32 + 5;
    const digest = createHmac('sha1', RFC_SECRET)
      .update(Buffer.from([0, 0, 0, 1, 0, 0, 0, 5]))
      .digest();
    const offset = (digest.at(-1) ?? 0) & 15;
    const expected = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
    expect(hotp(RFC_SECRET, counter)).toBe(String(expected).padStart(6, '0'));
    expect(hotp(RFC_SECRET, counter)).not.toBe(hotp(RFC_SECRET, 5));
  });
});

describe('TOTP (RFC 6238, annexe B, SHA-1)', () => {
  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('à %i s : %s', (seconds, code) => {
    const step = totpStep(seconds * 1_000);
    expect(hotp(RFC_SECRET, step, 8)).toBe(code);
    // Six chiffres : les six derniers des huit, zéros à gauche gardés (081804, 050471, 005924).
    expect(hotp(RFC_SECRET, step)).toBe(code.slice(2));
    expect(matchTotp(RFC_SECRET, code.slice(2), seconds * 1_000)).toBe(step);
  });
});

describe('matchTotp', () => {
  const NOW = 1_234_567_890_000;
  const STEP = totpStep(NOW);

  it('admet les pas T − 1, T et T + 1, et rend le pas du code', () => {
    for (const offset of [-1, 0, 1]) {
      expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, STEP + offset), NOW)).toBe(STEP + offset);
    }
    for (const offset of [-2, 2]) {
      expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, STEP + offset), NOW)).toBeNull();
    }
  });

  it('compare les trois codes, même quand le premier concorde', () => {
    for (const code of [hotp(RFC_SECRET, STEP - 1), hotp(RFC_SECRET, STEP + 1), '000000']) {
      let compared = 0;
      matchTotp(RFC_SECRET, code, NOW, (candidate, received) => {
        compared += 1;
        return timingSafeEqual(candidate, received);
      });
      expect(compared).toBe(3);
    }
  });

  it('rend le plus grand pas qui concorde', () => {
    expect(matchTotp(RFC_SECRET, '123456', NOW, () => true)).toBe(STEP + 1);
  });

  it.each(['', '12345', '1234567', '12345a', ' 123456', '１２３４５６', '123456\n'])(
    'refuse un code mal formé (%j) sans rien comparer',
    (code) => {
      let compared = 0;
      const result = matchTotp(RFC_SECRET, code, NOW, () => {
        compared += 1;
        return true;
      });
      expect(result).toBeNull();
      expect(compared).toBe(0);
    },
  );
});

describe('base32 (RFC 4648, sans remplissage)', () => {
  it.each([
    ['', ''],
    ['f', 'MY'],
    ['fo', 'MZXQ'],
    ['foo', 'MZXW6'],
    ['foob', 'MZXW6YQ'],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI'],
  ])('%j → %j', (text, encoded) => {
    expect(base32Encode(Buffer.from(text, 'ascii'))).toBe(encoded);
  });

  it('secret de 160 bits : 32 caractères, groupés par 4 pour la saisie manuelle', () => {
    const secret = generateTotpSecret();
    expect(secret).toHaveLength(TOTP_SECRET_BYTES);
    expect(base32Encode(secret)).toMatch(/^[A-Z2-7]{32}$/);
    expect(formatTotpSecret(RFC_SECRET)).toBe('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
  });
});

describe('URI otpauth', () => {
  it('encode chaque composant en pourcentage, espace en %20', () => {
    const uri = otpauthUri('CLIENT', "jeanne+deco'(1)@exemple.test", RFC_SECRET);
    expect(uri).toBe(
      'otpauth://totp/AMG%20Espace%20client:jeanne%2Bdeco%27%281%29%40exemple.test' +
        '?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AMG%20Espace%20client' +
        '&algorithm=SHA1&digits=6&period=30',
    );
    expect(uri).not.toContain('+');
  });

  it('porte l’émetteur de l’atelier pour l’admin', () => {
    const uri = new URL(otpauthUri('ADMIN', 'admin@exemple.test', RFC_SECRET));
    expect(uri.searchParams.get('issuer')).toBe('AMG Atelier');
    expect(decodeURIComponent(uri.pathname)).toContain('AMG Atelier:admin@exemple.test');
  });
});
