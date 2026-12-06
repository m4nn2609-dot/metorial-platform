import { combineQueueProcessors } from '@metorial/queue';
import { scriptingAstCacheCleanupProcessors } from './cleanupAstCache';
import { scriptingRetentionProcessors } from './cleanupRetention';
import { scriptingTelemetryFlushProcessors } from './flushTelemetry';

export {
  scriptingAstCacheCleanupCron,
  scriptingAstCacheCleanupQueue
} from './cleanupAstCache';
export {
  scriptingErrorRetentionCron,
  scriptingErrorRetentionQueue,
  scriptingUsageRetentionCron,
  scriptingUsageRetentionQueue
} from './cleanupRetention';
export {
  scriptingTelemetryFlushBucketQueue,
  scriptingTelemetryFlushClaimQueue,
  scriptingTelemetryFlushCron
} from './flushTelemetry';

export let scriptingQueueProcessor = combineQueueProcessors([
  scriptingTelemetryFlushProcessors,
  scriptingAstCacheCleanupProcessors,
  scriptingRetentionProcessors
]);
