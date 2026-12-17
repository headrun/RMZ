// Independent pre-release v1 wire baseline. Never rewrite from contracts:generate.
// Review changes with consumers. Preserve these legacy calls across additive revisions.
export const baseline = {
  version: '1.0.0', reads: 96, commands: 114,
  routes: 'e4f231a3a7ff9638430448050142017b8c1035e8a9261a4a5ff5d71c6adc3961',
  core: 'baf755f2a49ce252afdd5c8ae917b0b2b6b364fefec8d05b6ce27b5dadf6c762',
  schemas: {
    'access-and-safety': 'c756d88bec7266978e64ec89be0f999842b091956d48edd58ace4ded77164e44',
    bookings: 'a455b932ff571a7ff525e072bff16926f14be0dcc923a4453e0e7922ffe36618',
    'content-and-community': 'ae7fbc19c4c67ecc8e6529a90be7974912c790476810f5557d4bb97da801e255',
    events: '24e2ed4e22fb30e4df74b11b67d701e013bdcbbd2806940019d438775ff048ee',
    'food-ordering': 'beba5e6fc436b5baf98f323017468c9c0f34b39c6f3c2cd033a4032d355bad88',
    'identity-and-tenancy': '022f3d5191af764dfbc031b342e491ab4bc7983421511a10899b7a3c4a6ccfbc',
    mobility: 'e8bd1b50243c4ac090faca7ac6b0c97c22d7aaee16ee44c63bb866a4512ad764',
    notifications: '1daba9769285a6614f0909822b9c8ca46e231459dcfa9c37f69ed6ddafdce4fb',
    'payments-and-finance': 'a352929a4367e00bb943f3cd0d81b5bfa908b425bd538a6513f014a2bd26da90',
    reporting: 'dba17c1529334b9550f04df2e80c116bfc1e930dcd0f99a32ea9678392aacbd9',
    'runner-delivery': '238851de1fb28a8ed1bdbba9341db707810916c357354d264ffd71b1dfe07013',
    'visitors-and-parcels': '792ffab827cd6679d54f0ba240c1350beef1393bca0b081cc1edb0ef3fc68fa7',
    'workplace-services': '509ae51c8579eb1633440c74cf231d5564744d1779e8d95e62cfe4a233b4dec5',
  },
} as const;

export const priorRequests = [
  {
    method: 'POST', url: '/api/v1/auth/otp/request', operation: 'requestOtp',
    body: { target: { kind: 'ACCOUNT', uid: 'prior-user' } },
    input: { target: { kind: 'ACCOUNT', uid: 'prior-user' } }, result: { challengeId: 'challenge-a' },
  },
  {
    method: 'GET', url: '/api/v1/visits/visit-1/itinerary?memberId=member-a',
    operation: 'getVisitorItinerary', input: { id: 'visit-1', memberId: 'member-a' },
    result: { id: 'visit-1', memberId: 'member-a', entitlementId: 'pass-ref-a' },
  },
  {
    method: 'GET', url: '/api/v1/routes?mapVersion=4&stepFree=false&fromLocationId=lobby-a&toLocationId=room-6b',
    operation: 'getIndoorRoute', input: { mapVersion: 4, stepFree: false, fromLocationId: 'lobby-a', toLocationId: 'room-6b' },
    result: { mapVersion: 4 },
  },
  {
    method: 'POST', url: '/api/v1/visits/visit-1/check-ins', operation: 'checkInVisitor',
    body: { expectedVersion: 1, validationId: 'prior-scan', memberId: 'member-a' },
    input: { id: 'visit-1', expectedVersion: 1, validationId: 'prior-scan', memberId: 'member-a' },
    result: { state: 'ARRIVED', version: 2, arrivalId: 'arrival-a' },
  },
  {
    method: 'GET', url: '/api/v1/orders/meal-42', operation: 'getFoodOrder', input: { id: 'meal-42' },
    result: { orderId: 'meal-42', grossPaise: 20000, status: 'READY' },
  },
] as const;
