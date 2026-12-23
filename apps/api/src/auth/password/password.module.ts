// Mots de passe (ADR-0024, sections 4 et 7) : file Argon2id commune, hacheur (empreinte factice
// calculée au démarrage) et politique avec la liste hors ligne. Global : la connexion, la
// ré-authentification, le changement de mot de passe et l'activation partagent la même file.
// Liste absente ou altérée : la création de l'application échoue, l'API ne démarre pas.
import { Global, Module } from '@nestjs/common';
import { Argon2Queue } from './argon2-queue.js';
import { loadCommonPasswords } from './common-passwords.js';
import { PasswordHasher } from './password-hasher.js';
import { PasswordPolicy } from './password-policy.service.js';

export const ARGON2_QUEUE = Symbol('ARGON2_QUEUE');
export const PASSWORD_HASHER = Symbol('PASSWORD_HASHER');
export const PASSWORD_POLICY = Symbol('PASSWORD_POLICY');

@Global()
@Module({
  providers: [
    { provide: ARGON2_QUEUE, useFactory: () => new Argon2Queue() },
    {
      provide: PASSWORD_HASHER,
      useFactory: async () => {
        const hasher = new PasswordHasher();
        await hasher.init();
        return hasher;
      },
    },
    { provide: PASSWORD_POLICY, useFactory: () => new PasswordPolicy(loadCommonPasswords()) },
  ],
  exports: [ARGON2_QUEUE, PASSWORD_HASHER, PASSWORD_POLICY],
})
export class PasswordModule {}
