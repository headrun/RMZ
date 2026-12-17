import { RunnerProvider, runnerCommands } from '../../../apps/mobile/delivery-runner/src/binding';
import { Desk, type Content } from './duty/Desk';

export default function DeliveryRunner({ children }: Content) {
  return <Desk app="delivery-runner" commands={runnerCommands}
    install={({ adapter, createClient }, content) =>
      <RunnerProvider adapter={adapter} createClient={createClient}>{content}</RunnerProvider>}>
    {children}
  </Desk>;
}
