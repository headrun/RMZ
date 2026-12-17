import { isDeepStrictEqual } from 'node:util';

const signer = 'rmz-dev-auth-signer@rmz-campus-dev.iam.gserviceaccount.com';
const endpoint = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${signer}:signJwt`;
const audience = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const syntheticUid = /^synthetic-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const decode = segment => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));

// Server only. No ambient credentials, discovery, network defaults, caller claims or signer overrides.
export function createDevTokenIssuer({ transport, getAccessToken, now = Date.now }) {
  if (typeof transport !== 'function' || typeof getAccessToken !== 'function' || typeof now !== 'function') {
    throw new TypeError('Explicit development signing adapters required');
  }

  return async uid => {
    if (typeof uid !== 'string' || !syntheticUid.test(uid)) throw new Error('Synthetic development UID required');
    try {
      const token = await getAccessToken();
      if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error();
      const iat = Math.floor(now() / 1000);
      if (!Number.isSafeInteger(iat) || iat < 0) throw new Error();
      const claims = { iss: signer, sub: signer, aud: audience, iat, exp: iat + 120, uid };
      const response = await transport(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${token}`,
          'x-goog-user-project': 'rmz-campus-dev',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ payload: JSON.stringify(claims) }),
      });
      if (response.status !== 200 || response.redirected) throw new Error();
      const { keyId, signedJwt } = await response.json();
      if (typeof keyId !== 'string' || !keyId || typeof signedJwt !== 'string'
        || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(signedJwt)) throw new Error();

      // Check the IAM response against this request. Firebase verifies the signature at exchange.
      const [header, body] = signedJwt.split('.');
      const { alg, kid } = decode(header);
      const receivedAt = now();
      if (alg !== 'RS256' || kid !== keyId || !isDeepStrictEqual(decode(body), claims)
        || !Number.isSafeInteger(receivedAt) || receivedAt < iat * 1000 || receivedAt >= claims.exp * 1000) {
        throw new Error();
      }
      return signedJwt;
    } catch {
      throw new Error('Development token signing failed');
    }
  };
}
