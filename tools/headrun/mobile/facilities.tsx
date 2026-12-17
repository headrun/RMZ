import { operations } from '@rmz/contracts';
import { FacilitiesProvider, type ProofAdapter, type ProofTarget } from '../../../apps/mobile/facilities/src/device';
import { Status } from '../../../apps/mobile/facilities/src/ui';
import { Desk, type Content } from './duty/Desk';
import { previewPhoto } from './duty/Evidence';
import { privatePhotos } from './facilitiesPhoto';

const commands = {
  [operations.updateRepairProgress.permission]: 'routine',
  [operations.closeRepair.permission]: 'routine',
} as const;

function allowed({ authority, signal }: ProofTarget, permission: string) {
  return !signal.aborted && authority.tenant === 'headrun' && authority.campus === 'headrun-pilot' &&
    authority.role === 'facilities' && authority.resource === 'tower-a' && !!authority.shiftId &&
    authority.permissions.includes(permission);
}

const { uploadWorkPhoto } = privatePhotos;
const proof: ProofAdapter = {
  previewPhoto(reference, target, purpose) {
    if (!allowed(target, operations.getServiceRequest.permission)) return null;
    if (reference === 'pilot-' + purpose + '-photo') return previewPhoto(reference);
    return privatePhotos.previewPhoto?.(reference, target, purpose) ??
      <Status>Photo unavailable on this device.</Status>;
  },
  uploadWorkPhoto: uploadWorkPhoto && (async target => {
    if (!allowed(target, operations.closeRepair.permission)) return null;
    return uploadWorkPhoto(target);
  }),
  async selectAndUpload(target) {
    if (!allowed(target, operations.closeRepair.permission)) return null;
    const { requestId, expectedVersion } = target;
    // The explicit sample option never reads a file or sends a photo.
    return { requestId, expectedVersion, proofRef: 'pilot-repair-' + requestId, repairPhotoRef: 'pilot-repair-photo' };
  },
};

export default function Facilities({ children }: Content) {
  return <Desk app="facilities" commands={commands}
    install={({ adapter, createClient }, content) =>
      <FacilitiesProvider device={{ adapter, createClient, proof }}>{content}</FacilitiesProvider>}>
    {children}
  </Desk>;
}
