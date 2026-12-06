import { hydrateResourceOwners } from '@metorial/module-resource-actor';
import { badRequestError, ServiceError } from '@lowerdeck/error';
import { Paginator } from '@lowerdeck/pagination';
import { v } from '@lowerdeck/validation';
import { providerAuthExportService } from '@metorial-subspace/module-auth';
import { Controller } from '@metorial/rest';
import { dateFilterValidator } from '../../../lib/dateFilter';
import { normalizeArrayParam } from '../../../lib/normalizeArrayParam';
import { checkAccess } from '../../../middleware/checkAccess';
import { hasFlags } from '../../../middleware/hasFlags';
import { integrationsGroup, instancePath } from '../../../middleware/instanceGroup';
import { providerAuthExportPresenter } from '@metorial/presenters';

let providerAuthExportGroup = integrationsGroup.use(async ctx => {
  if (!ctx.params.providerAuthExportId) {
    throw new ServiceError(
      badRequestError({
        message: 'providerAuthExportId is required',
        description: 'The providerAuthExportId path parameter is required.'
      })
    );
  }

  let authExport = await providerAuthExportService.getProviderAuthExportById({
    instance: ctx.instance,
    providerAuthExportId: ctx.params.providerAuthExportId
  });

  return { authExport };
});

export let providerAuthExportController = Controller.create(
  {
    name: 'Provider Auth Exports',
    description: 'A provider auth export records a past export of authentication credentials.'
  },
  {
    list: integrationsGroup
      .get(
        instancePath(
          'provider-auth-config-exports',
          'providerDeployments.authConfigs.exports.list'
        ),
        {
          name: 'List provider auth exports',
          description: 'Returns a paginated list of provider auth exports.'
        }
      )
      .use(checkAccess({ possibleScopes: ['instance.provider.auth:read'] }))
      .use(hasFlags(['paid-oauth-export']))
      .outputList(providerAuthExportPresenter)
      .query(
        'default',
        Paginator.validate(
          v.object({
            id: v.optional(v.union([v.string(), v.array(v.string())]), {
              description: 'Filter by export ID(s)'
            }),
            provider_id: v.optional(v.union([v.string(), v.array(v.string())]), {
              description: 'Filter by provider ID(s)'
            }),
            provider_auth_credentials_id: v.optional(
              v.union([v.string(), v.array(v.string())]),
              { description: 'Filter by auth credentials ID(s)' }
            ),
            provider_auth_config_id: v.optional(v.union([v.string(), v.array(v.string())]), {
              description: 'Filter by auth config ID(s)'
            }),
            created_at: dateFilterValidator('provider auth export creation time'),
            updated_at: dateFilterValidator('provider auth export last update time')
          })
        )
      )
      .do(async ctx => {
        let paginator = await providerAuthExportService.listProviderAuthExports({
          instance: ctx.instance,
          allowDeleted: false,

          ids: normalizeArrayParam(ctx.query.id),
          providerIds: normalizeArrayParam(ctx.query.provider_id),
          providerAuthCredentialsIds: normalizeArrayParam(
            ctx.query.provider_auth_credentials_id
          ),
          providerAuthConfigIds: normalizeArrayParam(ctx.query.provider_auth_config_id),
          createdAt: ctx.query.created_at,
          updatedAt: ctx.query.updated_at
        });

        let list = await paginator.run(ctx.query);

        return Paginator.present(await hydrateResourceOwners(list), authExport =>
          providerAuthExportPresenter.present({
            authExport
          })
        );
      }),

    get: providerAuthExportGroup
      .get(
        instancePath(
          'provider-auth-config-exports/:providerAuthExportId',
          'providerDeployments.authConfigs.exports.get'
        ),
        {
          name: 'Get provider auth export',
          description: 'Retrieves a specific provider auth export by ID.'
        }
      )
      .use(checkAccess({ possibleScopes: ['instance.provider.auth:read'] }))
      .use(hasFlags(['paid-oauth-export']))
      .output(providerAuthExportPresenter)
      .do(async ctx => {
        return providerAuthExportPresenter.present(
          await hydrateResourceOwners({ authExport: ctx.authExport })
        );
      })
  }
);
