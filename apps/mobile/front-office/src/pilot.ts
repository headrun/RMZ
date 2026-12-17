// Keep the development adapter out of release builds. Web exports install
// their own provider above the router.
export const loadPilot = __DEV__ ? () => import('../../../../tools/headrun/mobile/front-office') : null;
