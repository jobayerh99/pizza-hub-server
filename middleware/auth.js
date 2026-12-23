import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ObjectId } from 'mongodb';
import { getDb } from '../db.js';

// ---------------------------------------------------------------------------
// Express JWT authentication (Phase 2)
// Tokens are issued by the Better Auth JWT plugin in pizza-hub-client and
// verified here against its public JWKS endpoint. Better Auth itself is
// NEVER used in Express. Authorization (role / blocked / subscription) is
// always read from the current MongoDB user document, never from JWT
// claims or client-supplied values.
// ---------------------------------------------------------------------------

const VALID_ROLES = new Set(['customer', 'vendor', 'admin']);

// --- Production-safe resolution of JWKS URL / issuer ---------------------
// Explicit AUTH_JWKS_URL / AUTH_ISSUER win, with two safeguards that fix
// the classic deployed failure (local .env copied to production):
//  1. Trailing slashes are normalized (issuer ".../" != JWT "iss" "...").
//  2. In production, localhost values are IGNORED in favor of values
//     derived from FRONTEND_URL/CLIENT_URL (the deployed frontend origin
//     that actually serves /api/auth/jwks). Derivation also applies when
//     the AUTH_* variables are unset entirely.
const stripTrailingSlashes = (v) => v?.trim().replace(/\/+$/, '') || '';
const frontendOrigin = stripTrailingSlashes(
    (process.env.FRONTEND_URL || process.env.CLIENT_URL || '').split(',')[0]
) || undefined;
const isLocalHostValue = (v) => {
    if (!v) return false;
    try {
        const { hostname } = new URL(v);
        return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    } catch {
        return false;
    }
};
const isProduction = process.env.NODE_ENV?.trim() === 'production';
const ignoreLocalhostInProd = (v) =>
    isProduction && !!frontendOrigin && !isLocalHostValue(frontendOrigin) && isLocalHostValue(v);

let jwksUrl = stripTrailingSlashes(process.env.AUTH_JWKS_URL) || undefined;
if (ignoreLocalhostInProd(jwksUrl)) {
    console.error(`AUTH_JWKS_URL points to localhost in production; deriving from FRONTEND_URL instead`);
    jwksUrl = undefined;
}
if (!jwksUrl && frontendOrigin) {
    jwksUrl = `${frontendOrigin}/api/auth/jwks`;
}

let issuer = stripTrailingSlashes(process.env.AUTH_ISSUER) || undefined;
if (ignoreLocalhostInProd(issuer)) {
    console.error('AUTH_ISSUER points to localhost in production; deriving from FRONTEND_URL instead');
    issuer = undefined;
}
if (!issuer && frontendOrigin) {
    issuer = frontendOrigin;
}
const audience = process.env.AUTH_AUDIENCE?.trim() || 'pizza-hub-express';

// Created once at module scope so jose can cache/refresh public keys.
let jwks = null;
if (jwksUrl) {
    try {
        jwks = createRemoteJWKSet(new URL(jwksUrl));
    } catch {
        console.error('AUTH_JWKS_URL is not a valid URL; JWT verification disabled');
    }
}
const algorithm = process.env.AUTH_JWT_ALGORITHM?.trim() || 'EdDSA';
// Better Auth's MongoDB adapter uses singular collection names by default.
const userCollection = process.env.AUTH_USER_COLLECTION?.trim() || 'user';

const unauthorized = (res) =>
    res.status(401).json({ success: false, error: 'Unauthorized' });

function toSafeUser(doc) {
    const id = doc.id ?? doc._id;
    return {
        id: id ? String(id) : '',
        name: doc.name ?? null,
        email: doc.email ?? null,
        image: doc.image ?? null,
        role: VALID_ROLES.has(doc.role) ? doc.role : null,
        isBlocked: doc.isBlocked === true,
        businessName: doc.businessName ?? null,
        subscriptionPlan: doc.subscriptionPlan === 'premium' ? 'premium' : 'free',
        subscriptionExpiresAt: doc.subscriptionExpiresAt ?? null,
    };
}

async function findUserBySubject(sub) {
    const collection = getDb().collection(userCollection);
    const candidates = [{ _id: sub }];
    if (ObjectId.isValid(sub)) {
        candidates.push({ _id: new ObjectId(sub) });
    }
    const byUnderscoreId = await collection.findOne({ $or: candidates });
    if (byUnderscoreId) return byUnderscoreId;
    return collection.findOne({ id: sub });
}

export async function requireAuth(req, res, next) {
    try {
        if (!jwks) {
            console.error('AUTH_JWKS_URL is not configured');
            return res
                .status(500)
                .json({ success: false, error: 'Authentication is not configured' });
        }

        const header = req.get('authorization') || '';
        const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
        if (!match) {
            return unauthorized(res);
        }

        let payload;
        try {
            ({ payload } = await jwtVerify(match[1], jwks, {
                issuer,
                audience,
                algorithms: [algorithm],
            }));
        } catch (err) {
            // Safe diagnostics: log only the jose/network error class
            // (signature mismatch, expired, issuer/audience claim,
            // JWKS fetch failure...) — never the token itself. The
            // client still receives a generic 401.
            console.error(
                'JWT verification failed:',
                err?.code || err?.name || 'unknown',
                `(jwks=${jwksUrl ?? 'unset'}, issuer=${issuer ?? 'unset'}, audience=${audience ?? 'unset'})`
            );
            return unauthorized(res);
        }

        if (!payload.sub || typeof payload.sub !== 'string') {
            return unauthorized(res);
        }

        const userDoc = await findUserBySubject(payload.sub);
        if (!userDoc) {
            return unauthorized(res);
        }

        if (userDoc.isBlocked === true) {
            return res.status(403).json({ success: false, error: 'Account is blocked' });
        }

        // Persisted expiry transition: an expired Premium entitlement is
        // written back as Free exactly once (subsequent reads see 'free').
        if (
            userDoc.subscriptionPlan === 'premium' &&
            (!userDoc.subscriptionExpiresAt ||
                new Date(userDoc.subscriptionExpiresAt).getTime() <= Date.now())
        ) {
            userDoc.subscriptionPlan = 'free';
            getDb()
                .collection(userCollection)
                .updateOne(
                    { _id: userDoc._id },
                    { $set: { subscriptionPlan: 'free', premiumExpiredAt: new Date() } }
                )
                .catch(() => {});
        }

        const user = toSafeUser(userDoc);
        if (!VALID_ROLES.has(user.role)) {
            return res.status(403).json({ success: false, error: 'Forbidden' });
        }

        req.auth = { userId: user.id, user };
        return next();
    } catch (err) {
        console.error('Authentication middleware error:', err.message);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
}

/**
 * Role guard. Use AFTER requireAuth. Always checks the role loaded from
 * MongoDB in requireAuth — never client- or JWT-claim-supplied roles.
 * Usage: requireRole('admin') or requireRole('vendor', 'admin')
 */
export function requireRole(...roles) {
    return (req, res, next) => {
        if (!req.auth?.user) {
            return unauthorized(res);
        }
        if (!roles.includes(req.auth.user.role)) {
            return res.status(403).json({ success: false, error: 'Forbidden' });
        }
        return next();
    };
}
