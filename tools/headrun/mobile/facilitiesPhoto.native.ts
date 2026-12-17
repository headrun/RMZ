import type { ProofAdapter } from '../../../apps/mobile/facilities/src/device';

// A browser file picker is not an approved installed-device capture adapter.
export const privatePhotos: Pick<ProofAdapter, 'previewPhoto' | 'uploadWorkPhoto'> = {};
