import { operations, type Authority } from '@rmz/contracts';
import { Platform } from 'react-native';
import { SecurityProvider } from '../../../apps/mobile/security/src/Equipment';
import type { SecurityDevice } from '../../../apps/mobile/security/src/device';
import { Desk, type Content } from './duty/Desk';
import { isNamedStaff } from './duty/grants';

const commands = {
  [operations.validateCampusPass.permission]: 'sensitive',
  [operations.confirmCampusPassage.permission]: 'sensitive',
  [operations.acceptIncident.permission]: 'sensitive',
  [operations.recordIncidentResponse.permission]: 'sensitive',
  [operations.checkInVisitor.permission]: 'sensitive',
  [operations.admitPreapprovedVehicle.permission]: 'sensitive',
  [operations.recordPatrolCheckpoint.permission]: 'routine',
} as const;

function patrolRound(guard: Readonly<Authority>) {
  if (guard.tenant !== 'headrun' || guard.campus !== 'headrun-pilot' || guard.role !== 'guard' ||
      guard.resource !== 'gate-a' || !guard.shiftId) return;
  if (guard.principal === 'pilot-guard' && guard.shiftId === 'shift-guard') return 'patrol-a';
  if (isNamedStaff(guard)) return 'patrol-' + guard.shiftId;
}

function pilotDevice(scanPass: SecurityDevice['scanPass']): SecurityDevice {
  // Only the web exercise has an image reader and simulated crossing.
  const reader: SecurityDevice = Platform.OS === 'web' && scanPass ? {
    scanPass,
    simulatePassage(validationId, direction, signal) {
      signal.throwIfAborted();
      return 'pilot-' + direction.toLowerCase() + '-' + validationId;
    },
  } : {};
  return {
    ...reader,
    simulatedOperations: true,
    assignment: guard => ({ roundId: patrolRound(guard) }),
    async checkpointProof(round, checkpoint, signal, guard) {
      signal.throwIfAborted();
      if (round !== patrolRound(guard) || !['north-a', 'lobby-a'].includes(checkpoint)) {
        throw new Error('Unknown pilot checkpoint');
      }
      return (round === 'patrol-a' ? 'pilot' : round) + '-' + checkpoint;
    },
  };
}

export default function Security({ children }: Content) {
  return <Desk app="security" commands={commands}
    install={({ adapter, createClient, scan }, content) =>
      <SecurityProvider adapter={adapter} createClient={createClient} device={pilotDevice(scan)}>
        {content}
      </SecurityProvider>}>
    {children}
  </Desk>;
}
