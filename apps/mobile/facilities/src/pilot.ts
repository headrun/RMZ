// Metro selects the native duty desk and excludes the browser picker.
export const loadPilot = __DEV__ ? () => import('../../../../tools/headrun/mobile/facilities') : null;
