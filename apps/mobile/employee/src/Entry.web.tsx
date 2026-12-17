import { useCampus, useCampusClock } from './domain';
import { SignedOut } from './screens/Secondary';
import { EmployeeShell } from './shell/EmployeeShell';

/** The local preview owns the synthetic clock, store and navigation tree. */
export default function EmployeePreview() {
  useCampusClock();
  const signedIn = useCampus((state) => state.signedIn);
  return signedIn ? <EmployeeShell /> : <SignedOut />;
}
