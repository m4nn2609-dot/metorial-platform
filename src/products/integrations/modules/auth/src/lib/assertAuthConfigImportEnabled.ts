import { forbiddenError, ServiceError } from '@lowerdeck/error';
import { db, type Tenant, withPrimaryReads } from '@metorial-subspace/db';

export let assertAuthConfigImportEnabled = async (tenant: Pick<Tenant, 'oid'>) => {
  let policy = await withPrimaryReads(() =>
    db.tenant.findUnique({
      where: { oid: tenant.oid },
      select: { allowAuthConfigImport: true }
    })
  );

  if (policy?.allowAuthConfigImport !== true) {
    throw new ServiceError(
      forbiddenError({
        message: 'Auth config import is not enabled for this project'
      })
    );
  }
};
