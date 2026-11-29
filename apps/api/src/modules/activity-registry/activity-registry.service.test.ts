import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ACTIVITY_REGISTRY, REGISTRY_VERSION } from '@forgeops/contracts';
import { AppError } from '../../common/errors/app-error';
import { ActivityRegistryService, toActivityDto, toJsonSchema } from './activity-registry.service';

describe('ActivityRegistryService', () => {
  const service = new ActivityRegistryService();

  it('lists every registry entry with the registry version', () => {
    const catalog = service.list();
    expect(catalog.registryVersion).toBe(REGISTRY_VERSION);
    expect(catalog.items).toHaveLength(ACTIVITY_REGISTRY.length);
  });

  it('produces JSON-serialisable DTOs without zod schemas or functions', () => {
    for (const a of ACTIVITY_REGISTRY) {
      const dto = toActivityDto(a);
      const json = JSON.parse(JSON.stringify(dto)) as unknown;
      expect(json).toEqual(dto);
      expect(dto).not.toHaveProperty('inputSchema');
      expect(dto).not.toHaveProperty('resultSchema');
    }
  });

  it('does not share mutable references with the registry', () => {
    const dto = toActivityDto(ACTIVITY_REGISTRY[0]!);
    dto.retry.maximumAttempts = 999;
    dto.inputFields.pop();
    expect(ACTIVITY_REGISTRY[0]!.retry.maximumAttempts).not.toBe(999);
    expect(ACTIVITY_REGISTRY[0]!.inputFields.length).toBeGreaterThan(dto.inputFields.length);
  });

  it('throws 404 ACTIVITY_NOT_FOUND for unknown types', () => {
    expect(() => service.get('core.unknown')).toThrow(AppError);
    try {
      service.get('core.unknown');
    } catch (e) {
      expect((e as AppError).statusCode).toBe(404);
      expect((e as AppError).code).toBe('ACTIVITY_NOT_FOUND');
    }
  });

  it('converts schemas for input shape and degrades gracefully', () => {
    expect(toJsonSchema(z.object({ a: z.string().default('x') }))).toMatchObject({ type: 'object', properties: { a: { type: 'string' } } });
    // Unrepresentable parts (e.g. transforms/custom) never throw.
    expect(() => toJsonSchema(z.custom<string>(() => true))).not.toThrow();
    expect(() => toJsonSchema(z.string().transform((s) => s.length))).not.toThrow();
    expect(toJsonSchema({} as z.ZodType)).toBeNull();
  });
});
