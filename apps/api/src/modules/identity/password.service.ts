import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';

/**
 * Argon2id hashing (ADR-010). Parameters follow the OWASP minimum for Argon2id
 * (19 MiB memory, 2 iterations, parallelism 1).
 */
const OPTIONS = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

@Injectable()
export class PasswordService {
  /** A valid hash of a random value, verified when the user is unknown so timing does not reveal account existence. */
  private dummyHash: Promise<string> | null = null;

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  async verifyAgainstDummy(password: string): Promise<void> {
    this.dummyHash ??= hash('forgeops-timing-equalizer-' + Math.random(), OPTIONS);
    await this.verify(await this.dummyHash, password);
  }
}
