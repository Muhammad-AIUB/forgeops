import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { REQUIRED_PERMISSIONS } from '../../common/auth/decorators';
import { ExecutionController } from './execution.controller';

const required = (handler: keyof ExecutionController): unknown => Reflect.getMetadata(REQUIRED_PERMISSIONS, ExecutionController.prototype[handler]);

describe('ExecutionController authorization (L4.5)', () => {
  it('reconcile requires exactly the dedicated execution:reconcile permission; execution:cancel alone is not enough', () => {
    expect(required('reconcile')).toEqual(['execution:reconcile']);
  });

  it('cancel keeps requiring execution:cancel', () => {
    expect(required('cancel')).toEqual(['execution:cancel']);
  });
});
