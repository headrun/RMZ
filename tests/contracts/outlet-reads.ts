// Reviewed additions to the independent v1 consumer fixture. These are literal
// expectations, outside the contract and SDK generators.
export const outletReads = {
  getOutletStock: {
    owner: 'food-ordering', method: 'GET', path: '/api/v1/outlets/{id}/stock',
    permission: 'food-ordering.getOutletStock',
    input: 'f13cc518b8a9d95a2c66e4813fc1b79ec8b7f16fd201b434cf75fc7863425208',
    output: '1769b130cc2f8ca9fedeefb252165391dc868bbfdc489f4d00c4a560b561e9d6',
  },
  getOutletBenefits: {
    owner: 'reporting', method: 'GET', path: '/api/v1/reports/outlets/{id}/benefits',
    permission: 'reporting.getOutletBenefits',
    input: '9c21102a8f8599cf35530e305cd68cf32df171e2c45e702d657bc167abd29c25',
    output: '4d80fae7e56ee1a30311086e458bd5e8ed8974a3ed6f13e7c28501724cc7ccdb',
  },
} as const;
