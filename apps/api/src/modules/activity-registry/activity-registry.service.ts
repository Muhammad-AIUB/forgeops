import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  ACTIVITY_REGISTRY,
  REGISTRY_VERSION,
  latestActivityVersion,
  type ActivityCatalogDto,
  type ActivityDefinition,
  type ActivityDto,
} from '@forgeops/contracts';
import { AppError } from '../../common/errors/app-error';

/** Converts a zod schema to JSON Schema for display. Returns null (never throws) when conversion fails. */
export function toJsonSchema(schema: z.ZodType): unknown {
  try {
    return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  } catch {
    return null;
  }
}

/**
 * Data-only view of a Registry entry. Only descriptive fields are copied: zod schemas (which can
 * hold refinements/transforms) are converted to plain JSON Schema, so nothing executable is exposed.
 */
export function toActivityDto(activity: ActivityDefinition): ActivityDto {
  return {
    type: activity.type,
    version: activity.version,
    displayName: activity.displayName,
    description: activity.description,
    category: activity.category,
    risk: activity.risk,
    approvalRequired: activity.approvalRequired,
    simulated: activity.simulated,
    timeoutSeconds: activity.timeoutSeconds,
    retry: { ...activity.retry },
    availability: { ...activity.availability },
    inputFields: activity.inputFields.map((f) => ({ ...f, ...(f.options ? { options: [...f.options] } : {}) })),
    inputJsonSchema: toJsonSchema(activity.inputSchema),
    resultJsonSchema: toJsonSchema(activity.resultSchema),
  };
}

/** Read-only HTTP view of the shared Activity Registry catalog (Feature 07). No tables. */
@Injectable()
export class ActivityRegistryService {
  private readonly catalog: ActivityCatalogDto = {
    registryVersion: REGISTRY_VERSION,
    items: ACTIVITY_REGISTRY.map(toActivityDto),
  };

  list(): ActivityCatalogDto {
    return this.catalog;
  }

  /** Latest version of an activity type; unknown type → 404 ACTIVITY_NOT_FOUND. */
  get(type: string): ActivityDto {
    const activity = latestActivityVersion(type);
    if (!activity) throw AppError.notFound('Activity', 'ACTIVITY_NOT_FOUND');
    return toActivityDto(activity);
  }
}
