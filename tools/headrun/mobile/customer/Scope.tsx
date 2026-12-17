import { createContext, useContext } from 'react';
import type { Customer } from './session';

// Features receive verified resource IDs and already scoped device actions.
// They cannot create clients or switch grants.
type Scope = Pick<Customer, 'newId'> & Partial<Pick<Customer,
  'resources' | 'canRequestPass' | 'issueGuestLink' | 'chooseRepairPhoto' | 'readRepairPhoto'>>;
const Context = createContext<Scope>({ newId: () => globalThis.crypto.randomUUID() });

export const CustomerScope = Context.Provider;
export function useCustomerScope() {
  return useContext(Context);
}
