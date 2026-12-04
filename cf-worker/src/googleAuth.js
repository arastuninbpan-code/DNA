// Обмен service-account JWT на короткоживущий OAuth2 access token для Firestore REST API.
// Admin SDK в Cloudflare Workers недоступен (он рассчитан на Node), поэтому делаем этот обмен
// вручную — ровно то же самое, что Admin SDK делает внутри себя.
import { signJwt } from './jwt.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const SHEETS_READ_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

// Кэш в памяти изолята — Worker может обработать несколько запросов на одном изоляте подряд,
// не имеет смысла ходить за новым токеном на каждый вызов (токен живёт час).
const tokenCache = new Map();

export function getFirestoreAccessToken(clientEmail, privateKeyPem) {
  return getScopedAccessToken(clientEmail, privateKeyPem, FIRESTORE_SCOPE);
}

export function getSheetsReadOnlyAccessToken(clientEmail, privateKeyPem) {
  return getScopedAccessToken(clientEmail, privateKeyPem, SHEETS_READ_SCOPE);
}

async function getScopedAccessToken(clientEmail, privateKeyPem, scope) {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = scope + ':' + clientEmail;
  const cached = tokenCache.get(cacheKey);
  if (cached && now < cached.expiresAt - 60) return cached.token;

  const claims = {
    iss: clientEmail,
    scope,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  };
  const assertion = await signJwt(claims, privateKeyPem);

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`Google OAuth2 token exchange failed: ${res.status}`);
  }
  const json = await res.json();
  if (!json.access_token || !Number.isFinite(json.expires_in)) {
    throw new Error('Invalid Google OAuth2 token response');
  }
  tokenCache.set(cacheKey, { token: json.access_token, expiresAt: now + json.expires_in });
  return json.access_token;
}

// Firebase custom token — тот же принцип, что "Authenticate Using JWT Without the Admin SDK"
// в документации Firebase: JWT, подписанный service-account ключом, с полем uid.
export async function createCustomToken(clientEmail, privateKeyPem, uid) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: clientEmail,
    sub: clientEmail,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 3600,
    uid,
  };
  return signJwt(claims, privateKeyPem);
}
