import { Platform } from 'react-native';
import { z } from 'zod';
import { FrontOfficeProvider, frontOfficeCommands } from '../../../apps/mobile/front-office/src/runtime';
import { Desk, type Content } from './duty/Desk';
import { previewPhoto } from './duty/Evidence';

function visitChanged() {
  if (Platform.OS !== 'web') return;
  // A hint carries neither the visitor nor an authorisation decision.
  try {
    const channel = new BroadcastChannel('rmz-visitor-access');
    try { channel.postMessage('refresh'); } finally { channel.close(); }
  } catch {
    // Polling still observes the confirmed operation if the channel is unavailable.
  }
}

const memberId = z.uuid();
const parcelRecipient = {
  hint: 'Ask for the parcel recipient ID shown in Me in the Employee app. For the sample employee, enter pilot-employee.',
  parse(value: string) {
    const id = value.trim().toLowerCase();
    return id === 'pilot-employee' || memberId.safeParse(id).success ? id : undefined;
  },
};

export default function FrontOffice({ children }: Content) {
  return <Desk app="front-office" commands={frontOfficeCommands}
    install={({ adapter, createClient, scan, replacement, facilitiesStaff }, content) =>
      <FrontOfficeProvider device={{
        adapter, createClient, visitChanged, previewPhoto,
        facilitiesStaff, parcelRecipient,
        replacement,
        async claimEvidence(claimId, action, signal) {
          signal.throwIfAborted();
          return 'pilot-' + action.toLowerCase() + '-' + claimId;
        },
        reader: scan && {
          scanVisitor: signal => scan('desk-a', signal),
          async scanRecipient(parcelId, signal) {
            const input = await scan('desk-a', signal);
            signal.throwIfAborted();
            return { ...input, scanId: 'parcel-' + parcelId + '-' + input.scanId };
          },
        },
      }}>
        {content}
      </FrontOfficeProvider>}>
    {children}
  </Desk>;
}
