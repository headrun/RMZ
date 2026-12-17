// Only Metro's development graph needs the pilot login and native duty desk.
export const loadPilot = __DEV__ ? () => import('../../../../tools/headrun/mobile/delivery-runner') : null;
