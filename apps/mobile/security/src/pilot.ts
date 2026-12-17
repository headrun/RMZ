// Metro resolves the pilot's Desk to the native implementation. Keep the
// import itself behind the development guard so it drops out of release builds.
export const loadPilot = __DEV__ ? () => import('../../../../tools/headrun/mobile/security') : null;
