export { adapterPermissions, createMessagingAdapter } from './adapter.ts';
export { createMessagingSimulator } from './simulator.ts';
export type { AdapterOptions, Authorize, Claim, Locator, ProviderEvent, Transport } from './adapter.ts';
export type { Configuration, Destination, Packet } from './channel.ts';
export type { SimulationOptions } from './simulator.ts';
export type {
  Attempt, Evidence, MessagingProvider, Receipt, Submission, SubmissionResult,
} from '../../../../specs/integrations/messaging/contract.ts';
