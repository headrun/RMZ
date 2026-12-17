// Internal HTTP v1 adapter. Credentials and HTTP are always supplied by the host.
const scope = 'https://www.googleapis.com/auth/firebase.messaging';
const bundleId = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const packageName = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;

export function configuredForPush(config, platform) {
  const app = platform === 'ios' ? config?.iosBundleId : config?.androidPackage;
  return typeof app === 'string' && (platform === 'ios' ? bundleId : packageName).test(app)
    && typeof config.projectId === 'string' && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(config.projectId)
    && typeof config.getAccessToken === 'function' && typeof config.transport === 'function'
    && (config.validateOnly === undefined || typeof config.validateOnly === 'boolean');
}

export async function postPush(config, { to, platform, expiresAt }, now) {
  const { projectId, androidPackage, iosBundleId, validateOnly = true, getAccessToken, transport } = config;
  let token;
  try {
    token = await getAccessToken({ scope });
  } catch {
    return 'AUTH_FAILED';
  }
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) return 'AUTH_FAILED';

  // Recheck after the async token lookup. Never include the event or its identifiers.
  const remaining = expiresAt - now();
  if (!(remaining > 0)) return 'EXPIRED';
  const notification = { title: 'RMZ Campus', body: 'Open the app to view your update.' };
  const message = { fid: to };
  if (platform === 'ios') {
    message.apns = {
      headers: {
        'apns-topic': iosBundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(expiresAt / 1000)),
      },
      payload: { aps: { alert: notification } },
    };
  } else {
    message.android = {
      restricted_package_name: androidPackage,
      ttl: `${Math.min(2_419_200, Math.floor(remaining / 1000))}s`,
      notification,
    };
  }

  const response = await transport(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ validate_only: validateOnly, message }),
  });
  if (response.status === 404) {
    const { error } = await response.json();
    if (error?.details?.some(detail => detail?.['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError'
      && detail.errorCode === 'UNREGISTERED')) return 'UNREGISTERED';
  }
  if (response.status === 429) return 'THROTTLED';
  if (response.status >= 400 && response.status < 500 && response.status !== 408) return 'REJECTED';
  if (response.status !== 200) return 'OUTCOME_UNKNOWN';
  const result = await response.json();
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'OUTCOME_UNKNOWN';
  if (validateOnly && Object.keys(result).length === 0) return 'validated';
  const prefix = `projects/${projectId}/messages/`;
  if (result.error || !result.name?.startsWith(prefix) || !/^[^/\s]+$/.test(result.name.slice(prefix.length))) {
    return 'OUTCOME_UNKNOWN';
  }
  return validateOnly ? 'validated' : 'accepted';
}
