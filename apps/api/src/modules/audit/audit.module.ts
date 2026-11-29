import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/** Global so every module can record audit events through the public AuditService. */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
