import Stripe from 'stripe';

// Server-only Stripe client. The secret key lives only in the Express
// environment and is never exposed to the frontend.
let stripe = null;

export function getStripe() {
    if (!stripe) {
        const key = process.env.STRIPE_SECRET_KEY?.trim();
        if (!key) {
            throw new Error('STRIPE_SECRET_KEY is not configured');
        }
        stripe = new Stripe(key);
    }
    return stripe;
}

export function getPremiumPriceId() {
    return process.env.STRIPE_PREMIUM_PRICE_ID?.trim() || '';
}

export function getFrontendUrl() {
    return (process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:3000')
        .split(',')[0]
        .trim()
        .replace(/\/$/, '');
}

// Premium is a one-year entitlement granted per verified $20 one-time
// payment (adapted lifecycle — see routes/subscriptions.js).
export function premiumExpiresAt(fromDate = new Date()) {
    const d = new Date(fromDate);
    d.setUTCFullYear(d.getUTCFullYear() + 1);
    return d;
}

// Single Premium-eligibility rule used across the server: plan must be
// "premium" AND the expiration must exist and be in the future. An
// expired (or dateless) entitlement is Free.
export function isPremiumActive(user, now = new Date()) {
    return (
        user?.subscriptionPlan === 'premium' &&
        !!user.subscriptionExpiresAt &&
        new Date(user.subscriptionExpiresAt).getTime() > now.getTime()
    );
}
