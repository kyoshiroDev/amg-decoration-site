// Clés de l'authentification (ADR-0024, sections 3 et 4) : format de `TOTP_KEYS` et de
// `RECOVERY_PEPPER`, version courante, sous-clés HKDF distinctes par usage, empreinte HMAC de
// l'email, et aucune valeur dans les messages ni les sérialisations.
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AuthKeys, AuthKeysError, HKDF_INFO, deriveSubkey } from '../../src/auth/keys/auth-keys.js';
import {
  MAX_TOTP_KEY_VERSIONS,
  decodeMasterKey,
  parseTotpKeys,
  recoveryPepperError,
} from '../../src/auth/keys/totp-keys.js';
import { SECRET_MASK, SecretValue } from '../../src/config/secret-value.js';

const K1 = Buffer.alloc(32, 0x11).toString('base64url');
const K2 = Buffer.alloc(32, 0x22).toString('base64url');
const PEPPER = Buffer.alloc(32, 0x33).toString('base64url');

function keys(totp = `1:${K1},2:${K2}`, pepper = PEPPER): AuthKeys {
  return new AuthKeys({
    TOTP_KEYS: new SecretValue(totp),
    RECOVERY_PEPPER: new SecretValue(pepper),
  });
}

describe('parseTotpKeys', () => {
  it('lit une ou plusieurs versions ; la plus haute est courante, dans n’importe quel ordre', () => {
    const single = parseTotpKeys(`1:${K1}`);
    expect(single.ok && single.currentVersion).toBe(1);
    const several = parseTotpKeys(`7:${K2},3:${K1}`);
    expect(several.ok && several.currentVersion).toBe(7);
    expect(several.ok && [...several.keys.keys()]).toEqual([7, 3]);
    expect(several.ok && several.keys.get(3)).toEqual(Buffer.alloc(32, 0x11));
  });

  it.each([
    ['vide', ''],
    ['sans version', K1],
    ['version 0', `0:${K1}`],
    ['version à zéro initial', `01:${K1}`],
    ['version négative', `-1:${K1}`],
    ['version de plus d’un octet', `256:${K1}`],
    ['séparateur final', `1:${K1},`],
    ['espace', `1: ${K1}`],
    ['saut de ligne entre deux versions', `1:${K1}\n2:${K2}`],
    ['clé de 42 caractères', `1:${K1.slice(1)}`],
    ['clé avec remplissage', `1:${K1}=`],
    ['clé en base64 standard', `1:${K1.slice(0, 42)}+`],
    ['clé non canonique (bits de remplissage non nuls)', `1:${K1.slice(0, 42)}F`],
    ['version en double', `1:${K1},1:${K2}`],
  ])('refuse %s, sans citer la clé', (_label, raw) => {
    const parsed = parseTotpKeys(raw);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? '' : parsed.reason).not.toContain(K1.slice(0, 10));
  });

  it(`refuse plus de ${String(MAX_TOTP_KEY_VERSIONS)} versions`, () => {
    const entries = Array.from(
      { length: MAX_TOTP_KEY_VERSIONS + 1 },
      (_, i) => `${String(i + 1)}:${K1}`,
    );
    expect(parseTotpKeys(entries.join(',')).ok).toBe(false);
    expect(parseTotpKeys(entries.slice(1).join(',')).ok).toBe(true);
  });

  it('valide RECOVERY_PEPPER au même format', () => {
    expect(recoveryPepperError(PEPPER)).toBeNull();
    expect(recoveryPepperError(`${PEPPER}=`)).not.toBeNull();
    expect(recoveryPepperError(PEPPER.slice(1))).not.toBeNull();
    expect(decodeMasterKey(PEPPER)).toEqual(Buffer.alloc(32, 0x33));
  });
});

describe('deriveSubkey', () => {
  it('suit HKDF-SHA-256 (RFC 5869, cas de test 3 : sel et info vides)', () => {
    const ikm = Buffer.alloc(22, 0x0b);
    // OKM du cas 3 (42 octets) : les 32 premiers sont T(1), indépendants de la longueur demandée.
    const okm = '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d';
    expect(deriveSubkey(ikm, '').toString('hex')).toBe(okm);
  });
});

describe('AuthKeys', () => {
  it('rend la version courante et chaque version configurée', () => {
    const k = keys();
    expect(k.currentTotpKey.version).toBe(2);
    expect(k.totpKey(1)?.version).toBe(1);
    expect(k.totpKey(3)).toBeUndefined();
    expect(k.totpVersions).toEqual([1, 2]);
  });

  it('dérive des sous-clés distinctes pour chaque usage, jamais la clé maîtresse', () => {
    const k = keys();
    const all = [
      k.currentTotpKey.secretKey,
      k.currentTotpKey.ticketKey,
      k.totpKey(1)?.secretKey,
      k.totpKey(1)?.ticketKey,
      k.recoveryCodeKey,
      k.enrollmentCodeKey,
    ].map((key) => key?.toString('hex'));
    expect(new Set(all).size).toBe(all.length);
    for (const master of [Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x22), Buffer.alloc(32, 0x33)]) {
      expect(all).not.toContain(master.toString('hex'));
    }
    expect(k.currentTotpKey.secretKey).toEqual(
      deriveSubkey(Buffer.alloc(32, 0x22), HKDF_INFO.totpSecret),
    );
    expect(k.recoveryCodeKey).toEqual(deriveSubkey(Buffer.alloc(32, 0x33), HKDF_INFO.recoveryCode));
  });

  it('les informations HKDF sont toutes distinctes', () => {
    const infos = Object.values(HKDF_INFO);
    expect(new Set(infos).size).toBe(infos.length);
  });

  it('empreinte de l’email : HMAC de l’adresse normalisée, sans l’adresse, propre au poivre', () => {
    const k = keys();
    const hash = k.accountHash('amandine@example.test');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(k.accountHash('  Amandine@Example.TEST ')).toBe(hash);
    expect(hash).not.toContain('amandine');
    const other = keys(`1:${K1}`, Buffer.alloc(32, 0x44).toString('base64url'));
    expect(other.accountHash('amandine@example.test')).not.toBe(hash);
    // Adresse invalide : empreinte quand même (aucun oracle de format), normalisée de même.
    expect(k.accountHash(' Pas Une Adresse ')).toBe(k.accountHash('pas une adresse'));
  });

  it('ne laisse fuir aucune clé par sérialisation', () => {
    const k = keys();
    expect(JSON.stringify({ k })).toBe(`{"k":"${SECRET_MASK}"}`);
    expect(inspect(k)).toBe(SECRET_MASK);
    expect(String(k)).toBe(SECRET_MASK);
  });

  it.each([
    ['TOTP_KEYS', 'pas-une-cle', PEPPER],
    ['RECOVERY_PEPPER', `1:${K1}`, 'pas-un-poivre'],
  ])('refuse un %s mal formé (configuration construite sans loadEnv)', (name, totp, pepper) => {
    expect(() => keys(totp, pepper)).toThrow(AuthKeysError);
    expect(() => keys(totp, pepper)).toThrow(`${name} : format invalide`);
  });
});
