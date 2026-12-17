// Metro removes the simulated adapter from release builds.
export const loadPilot = __DEV__ ? () => import('../../../../tools/headrun/mobile/parking-valet') : null;
