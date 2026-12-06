import { v } from '@lowerdeck/validation';
import { defineSettings, setting } from '@metorial/settings';

export let scriptingSettings = defineSettings('scripting', {
  isolationMode: setting(v.optional(v.enumOf(['development', 'docker'])), {
    env: 'SCRIPTING_ISOLATION_MODE',
    default: 'development',
    audience: 'deployment'
  }),
  dockerImage: setting(v.optional(v.string()), {
    env: 'SCRIPTING_DOCKER_IMAGE',
    audience: 'deployment'
  }),
  workers: setting(v.optional(v.number()), {
    env: 'SCRIPTING_WORKERS',
    audience: 'deployment'
  }),
  maxActivePerWorker: setting(v.optional(v.number()), {
    env: 'SCRIPTING_MAX_ACTIVE_PER_WORKER',
    audience: 'deployment'
  }),
  maxQueued: setting(v.optional(v.number()), {
    env: 'SCRIPTING_MAX_QUEUED',
    audience: 'deployment'
  }),
  tenantAffinity: setting(v.optional(v.enumOf(['prefer', 'dedicated'])), {
    env: 'SCRIPTING_TENANT_AFFINITY',
    audience: 'deployment'
  })
});
