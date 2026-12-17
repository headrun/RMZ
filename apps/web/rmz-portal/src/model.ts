import type { ReactNode } from 'react';
import type { Input, Output } from '@rmz/contracts';
import type { MutationName } from '@rmz/query-hooks';

export const workspaces = {
  'site-admin': ['Site administration', 'Review sign-ups and assign access for this campus.'],
  'lobby-manager': ['Lobby desk', 'Coordinate repairs and bookings across your assigned tower.'],
  reception: ['Reception', 'Confirm arrivals at the desk and release approved parcels.'],
  supervisor: ['Security overview', 'Review today’s rounds and follow active calls for help.'],
  content: ['Campus communications', 'Plan and measure publications for the selected audience.'],
  finance: ['Daily reconciliation', 'Review the ledger, document exceptions and check whether the day can close.'],
} as const;
export type Role = keyof typeof workspaces;
export type Actions<K extends MutationName> = { [P in K]?: (input: Input<P>) => Promise<Output<P>> };

export interface Site extends Actions<'registerTenant' | 'decideVerification' | 'assignOperatorDuty' | 'revokeGrant' | 'configureCampusAccess' | 'createEmergencyBroadcast'> {
  role: 'site-admin';
  siteTools?: ReactNode;
  siteSetup?: { registration?: Readonly<Input<'registerTenant'>> };
  practice?: {
    registration: Input<'registerTenant'>;
    policy: Input<'configureCampusAccess'>;
    duty: Input<'assignOperatorDuty'>;
  };
  reviewPages?: ReactNode;
  refreshReviews?: () => Promise<Output<'listVerificationCases'>>;
  campus?: string;
  tenant?: string;
  getEmergencyBroadcast?: (input: Input<'getEmergencyBroadcast'>) => Promise<Output<'getEmergencyBroadcast'>>;
  review: Output<'listVerificationCases'>;
}
export interface Lobby extends Actions<'assignServiceRequest' | 'replyToHelpCase' | 'resolveHelpCase'> {
  role: 'lobby-manager';
  cases?: Output<'listHelpCases'>;
  openHelp?: (id: string) => void;
  conversation?: Output<'getHelpHistory'>;
  casePages?: ReactNode;
  messagePages?: ReactNode;
  helpUnavailable?: boolean;
  inspectRequest?: (id: string) => void;
  details?: Output<'getServiceRequest'>;
  issuePages?: ReactNode;
  bookingPages?: ReactNode;
  issues?: Output<'listServiceRequests'>;
  retryRequests?: () => Promise<Output<'listServiceRequests'>>;
  bookings?: Output<'listTowerBookings'>;
  retryBookings?: () => Promise<Output<'listTowerBookings'>>;
  rating?: Output<'getRatingSummary'>;
  selectClosed?: (id: string) => void;
}
export interface Desk extends Actions<'checkInVisitor' | 'checkOutVisitor' | 'logParcel' | 'collectParcel' | 'acceptParcelHandover' | 'offerParcelHandover' | 'receiveParcelDraft'> {
  role: 'reception';
  visitPages?: ReactNode;
  parcelPages?: ReactNode;
  visits: Output<'listExpectedVisitors'>;
  parcels: Output<'listParcels'>;
  scan?: () => Promise<{ validationId: string; target: Output<'resolveVisitorScan'>['target'] }>;
  recipient?: (parcelId: string) => Promise<string>;
  refreshParcels?: () => Promise<Output<'listParcels'>>;
  onVisitChanged?: () => void;
  sampleCode?: string;
}
interface ReportPanel {
  report?: Output<'getScopedReport'>;
  retryReport?: () => Promise<Output<'getScopedReport'>>;
}
export interface Safety extends Actions<'recordIncidentResponse'>, ReportPanel {
  role: 'supervisor';
  overviewPages?: ReactNode;
  alerts?: Output<'listIncidentAlerts'>;
  alertPages?: ReactNode;
  alertFailure?: boolean;
  round?: Output<'getPatrolRound'>;
  inspectRound?: (id: string) => void;
  historyPages?: ReactNode;
  overview: Output<'getSecurityOverview'>;
  history?: Output<'getIncident'>;
  selectIncident?: (id: string) => void;
}
export interface Publishing extends Actions<'createPublication' | 'revisePublication' | 'schedulePublication' | 'withdrawPublication'>, ReportPanel {
  role: 'content';
  audience: string;
  selectPublication?: (id?: string) => void;
  withdrawn?: string;
  survey?: Output<'getSurveyResults'>;
  publication?: Output<'previewPublication'>;
}
export interface Finance extends Actions<'documentFinanceException' | 'closeReconciliationDay' | 'setPartnerTerms' | 'openPayoutDispute' | 'resolvePayoutDispute'>, ReportPanel {
  role: 'finance';
  dayPicker?: { today: string; select: (day: string) => void };
  selectPartner?: (id: string) => void;
  partner?: string;
  accountError?: boolean;
  terms?: Output<'getPartnerTerms'>;
  payouts?: Output<'getPartnerPayouts'>;
  payoutPages?: ReactNode;
  getRefund?: (input: Input<'getRefund'>) => Promise<Output<'getRefund'>>;
  getPartnerTerms?: (input: Input<'getPartnerTerms'>) => Promise<Output<'getPartnerTerms'>>;
  exceptionPages?: ReactNode;
  tracePages?: ReactNode;
  ledger: Output<'getDailyReconciliation'>;
  trace?: Output<'getFinanceTrace'>;
  tracePayout?: string;
  selectTrace?: (id: string, payoutId?: string) => void;
  refreshFinance?: () => Promise<void>;
  exceptions: Output<'getReconciliationExceptions'>;
}
export type CampusControl = Pick<Site, 'role' | 'tenant' | 'campus' | 'createEmergencyBroadcast' | 'getEmergencyBroadcast'> & {
  campusOnly: true;
};
export type Panel = Site | CampusControl | Lobby | Desk | Safety | Publishing | Finance;
export type Submit = (run: () => Promise<string>) => void;

export function localTime(time: string) {
  return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
    .format(new Date(time));
}
export const instant = (local: string) => new Date(local + '+05:30').toISOString();
export const currency = (paise: number) => new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', minimumFractionDigits: 2,
}).format(paise / 100);
export const label = (value: string) => value.toLowerCase().replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
