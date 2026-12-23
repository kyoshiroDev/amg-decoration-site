// Application d'authentification simulée : lit le secret rendu à l'enrôlement et en tire les codes.
import { enrollmentStartResponseSchema, type EnrollmentStartResponse } from '@amg/shared-schemas';
import type { Browser } from './browser.js';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text: string): Buffer {
  let bits = '';
  for (const letter of text.replaceAll(' ', '')) {
    bits += BASE32.indexOf(letter).toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}

export interface StartedEnrollment extends EnrollmentStartResponse {
  readonly bytes: Buffer;
}

export async function startEnrollment(browser: Browser): Promise<StartedEnrollment> {
  const response = await browser.post('/auth/mfa/enrollment');
  const body = enrollmentStartResponseSchema.parse(response.json());
  return { ...body, bytes: base32Decode(body.secret) };
}
