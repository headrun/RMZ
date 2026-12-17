import type { CampusOptions, FixtureContext } from '../runtime/types.ts';
import { access } from './operations/access.ts';
import { mobility } from './operations/mobility.ts';
import { visitors } from './operations/visitors.ts';
import { workplace } from './operations/workplace.ts';

export { seedOperations } from '../visits/index.ts';
export { visitorValidation, recipientValidation, eventValidation } from './operations/access.ts';
export { seedOperationsFixtures } from './operations/fixtures.ts';
export { seedShuttles } from './operations/shuttles.ts';

type Service = 'access-and-safety' | 'mobility' | 'visitors-and-parcels' | 'workplace-services';

export function operationsOptions(context: FixtureContext) {
  return {
    'access-and-safety': access(context),
    mobility: mobility(context),
    'visitors-and-parcels': visitors(context),
    'workplace-services': workplace(context),
  } satisfies Pick<CampusOptions, Service>;
}
