import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { connectToMongoDB, getDb } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getFrontendUrl, getPremiumPriceId, getStripe, isPremiumActive, premiumExpiresAt } from '../lib/stripe.js';

// ---------------------------------------------------------------------------
// Vendor Premium subscriptions (Phase 5, adapted lifecycle)
//
// PAYMENT MODEL (owner-directed adaptation of the Master Prompt's recurring
// subscription wording): the existing configured Stripe Price is a $20
// ONE-TIME price. A verified successful payment grants exactly one year of
// Premium. No Stripe Subscription objects, no recurring billing, no
// lifetime access. Activation happens ONLY in the signed webhook handler.
// ---------------------------------------------------------------------------

class SubError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const router = Router();
const userCollection = () => getDb().collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user');
const txns = () => getDb().collection('transactions');
const toObjectId = (v) => (v instanceof ObjectId || !ObjectId.isValid(String(v)) ? v : new ObjectId(String(v)));

export async function ensureTransactionIndexes() {
    await Promise.all([
        txns().createIndex({ vendorId: 1, createdAt: -1 }),
        txns().createIndex({ status: 1, createdAt: -1 }),
        txns().createIndex({ vendorId: 1, status: 1, createdAt: -1 }),
        txns().createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
        txns().createIndex({ stripeEventId: 1 }, { unique: true, sparse: true }),
        txns().createIndex({ stripeInvoiceId: 1 }, { unique: true, sparse: true }),
        txns().createIndex({ stripeSubscriptionId: 1 }, { sparse: true }),
        txns().createIndex({ stripePaymentIntentId: 1 }, { sparse: true }),
    ]);
}

// Persist the free-plan transition once an entitlement has expired.
export async function syncExpiredPremium(user) {
    if (user?.subscriptionPlan === 'premium'
        && (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt).getTime() <= Date.now())) {
        await userCollection().updateOne(
            { _id: user._id },
            { $set: { subscriptionPlan: 'free', premiumExpiredAt: new Date() } }
        );
        user.subscriptionPlan = 'free';
    }
    return user;
}

function serializeTxn(t) {
    return {
        id: String(t._id),
        vendorId: String(t.vendorId),
        plan: t.plan,
        amount: t.amount,
        currency: t.currency,
        status: t.status,
        stripeSessionId: t.stripeSessionId ?? null,
        stripeSubscriptionId: t.stripeSubscriptionId ?? null,
        stripePaymentIntentId: t.stripePaymentIntentId ?? null,
        stripeCustomerId: t.stripeCustomerId ?? null,
        stripeInvoiceId: t.stripeInvoiceId ?? null,
        verifiedAt: t.verifiedAt ?? null,
        periodStart: t.periodStart ?? null,
        periodEnd: t.periodEnd ?? null,
        expiresAt: t.expiresAt ?? null,
        cancelledAt: t.cancelledAt ?? null,
        failureReason: t.failureReason ?? null,
        createdAt: t.createdAt ?? null,
    };
}

function subscriptionStatus(user, latestTxn) {
    if (isPremiumActive(user)) {
        if (user.stripeSubscriptionStatus === 'past_due') return 'past_due';
        if (user.premiumCancelledAt && user.subscriptionExpiresAt
            && new Date(user.subscriptionExpiresAt).getTime() > Date.now()) return 'cancelled';
        return 'active';
    }
    if (user.premiumCancelledAt && user.subscriptionExpiresAt
        && new Date(user.subscriptionExpiresAt).getTime() > Date.now()) return 'cancelled';
    if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt).getTime() <= Date.now()) return 'expired';
    if (latestTxn?.status === 'pending') return 'pending';
    return 'free';
}

async function latestTransaction(vendorId) {
    return txns().findOne({ vendorId: toObjectId(vendorId) }, { sort: { createdAt: -1 } });
}

function subscriptionPayload(user, latestTxn) {
    const active = isPremiumActive(user);
    return {
        subscriptionPlan: active ? 'premium' : 'free',
        isPremiumActive: active,
        status: subscriptionStatus(user, latestTxn),
        subscriptionExpiresAt: user.subscriptionExpiresAt ?? null,
        premiumCancelledAt: user.premiumCancelledAt ?? null,
        stripeSubscriptionId: user.stripeSubscriptionId ?? null,
        stripeSubscriptionStatus: user.stripeSubscriptionStatus ?? null,
        latestTransaction: latestTxn ? serializeTxn(latestTxn) : null,
    };
}

// -- Vendor subscription APIs ------------------------------------------------

const vendorOnly = [requireAuth, requireRole('vendor')];

router.get('/vendor/subscription', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const user = await syncExpiredPremium({ ...req.auth.user, _id: toObjectId(req.auth.userId) });
        const fresh = (await userCollection().findOne({ _id: toObjectId(req.auth.userId) })) ?? user;
        const latest = await latestTransaction(req.auth.userId);
        res.json({ success: true, data: subscriptionPayload(fresh, latest) });
    } catch (err) {
        next(err);
    }
});

router.get('/vendor/subscription/transactions', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const docs = await txns()
            .find({ vendorId: toObjectId(req.auth.userId) })
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray();
        res.json({ success: true, data: { transactions: docs.map(serializeTxn) } });
    } catch (err) {
        next(err);
    }
});

let priceCache = null;
async function getConfiguredPrice() {
    const priceId = getPremiumPriceId();
    if (!priceId) throw new SubError(500, 'Premium payments are not configured.');
    if (!priceCache || priceCache.id !== priceId) {
        const price = await getStripe().prices.retrieve(priceId);
        priceCache = price;
    }
    return priceCache;
}

router.post('/vendor/subscription/create-checkout-session', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const user = await userCollection().findOne({ _id: toObjectId(req.auth.userId) });
        if (!user) throw new SubError(404, 'Vendor account not found.');
        await syncExpiredPremium(user);
        if (isPremiumActive(user)) {
            throw new SubError(409, 'Premium is already active for this vendor account.');
        }

        const price = await getConfiguredPrice();
        // Use the ACTUAL configured Price type. The currently configured
        // Price is a one-time $20 price (verified against Stripe); if the
        // owner reconfigures STRIPE_PREMIUM_PRICE_ID to a recurring Price,
        // Checkout automatically uses subscription mode instead. A price
        // that is inactive or of an unknown type is rejected.
        if (!price.active || (price.type !== 'one_time' && price.type !== 'recurring')) {
            console.error(`Premium price ${price.id} is not an active one_time/recurring price (type=${price.type}, active=${price.active})`);
            throw new SubError(500, 'Premium payments are not configured correctly. Please contact support.');
        }
        const isRecurringPrice = price.type === 'recurring';

        const stripe = getStripe();
        const frontend = getFrontendUrl();

        // Optional post-payment return path (e.g. the Add Menu form the
        // vendor was filling in). STRICT allowlist of same-origin paths —
        // never an open redirect: anything else falls back to the default
        // subscription page.
        const ALLOWED_RETURN_PATHS = new Set([
            '/vendor-dashboard/menu-items/new',
            '/vendor-dashboard/subscription',
            '/vendor-dashboard',
            '/customer-dashboard',
        ]);
        const requestedReturnTo = typeof req.body?.returnTo === 'string' ? req.body.returnTo : '';
        const returnTo = ALLOWED_RETURN_PATHS.has(requestedReturnTo) ? requestedReturnTo : null;
        const withReturnTo = (path) => (returnTo ? `${path}?returnTo=${encodeURIComponent(returnTo)}` : path);

        // --- Concurrent-checkout reservation (Phase 6) ---
        // Claim the vendor's checkout slot atomically in MongoDB. A second
        // simultaneous request either reuses the still-open Stripe session
        // or receives 409 — it can never mint a parallel session.
        const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
        const existingReservation = user.checkoutReservation;
        if (existingReservation?.sessionId && existingReservation?.reservedAt
            && Date.now() - new Date(existingReservation.reservedAt).getTime() < RESERVATION_TTL_MS) {
            try {
                const existing = await stripe.checkout.sessions.retrieve(existingReservation.sessionId);
                if (existing.status === 'open' && existing.url) {
                    return res.status(200).json({
                        success: true,
                        data: { checkoutUrl: existing.url, sessionId: existing.id, reused: true },
                    });
                }
            } catch {
                // Session gone/expired: fall through and claim a fresh slot.
            }
        }
        const reservedAt = new Date();
        const claim = await userCollection().updateOne(
            {
                _id: user._id,
                $or: [
                    { checkoutReservation: { $exists: false } },
                    { 'checkoutReservation.reservedAt': { $lt: new Date(Date.now() - RESERVATION_TTL_MS) } },
                ],
            },
            { $set: { checkoutReservation: { reservedAt, sessionId: null } } }
        );
        if (claim.matchedCount === 0) {
            throw new SubError(409, 'A Premium checkout is already in progress for this account. Complete or expire that session before starting another.');
        }

        let session;
        try {
            const checkoutParams = {
                mode: isRecurringPrice ? 'subscription' : 'payment',
                line_items: [{ price: price.id, quantity: 1 }],
                success_url: `${frontend}/payment/success?session_id={CHECKOUT_SESSION_ID}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ''}`,
                cancel_url: withReturnTo(`${frontend}/payment/cancel`),
                customer_email: user.email,
                metadata: { vendor_id: String(user._id), plan: 'premium' },
            };
            if (isRecurringPrice) {
                checkoutParams.subscription_data = { metadata: { vendor_id: String(user._id) } };
            } else {
                checkoutParams.payment_intent_data = { metadata: { vendor_id: String(user._id) } };
            }
            session = await stripe.checkout.sessions.create(
                checkoutParams,
                { idempotencyKey: `premium-checkout-${user._id}-${reservedAt.getTime()}` }
            );
        } catch (err) {
            await userCollection().updateOne(
                { _id: user._id },
                { $unset: { checkoutReservation: '' } }
            );
            throw err;
        }
        await userCollection().updateOne(
            { _id: user._id },
            { $set: { 'checkoutReservation.sessionId': session.id } }
        );

        await txns().updateOne(
            { stripeSessionId: session.id },
            {
                $setOnInsert: {
                    vendorId: user._id,
                    plan: 'premium',
                    amount: price.unit_amount !== null ? price.unit_amount / 100 : null,
                    currency: price.currency,
                    stripeSessionId: session.id,
                    stripeSubscriptionId: typeof session.subscription === 'string'
                        ? session.subscription
                        : session.subscription?.id ?? null,
                    // stripePaymentIntentId / stripeEventId intentionally
                    // OMITTED (not null): sparse unique indexes must not
                    // index pending records that lack them yet.
                    stripeCustomerId: session.customer ?? null,
                    status: 'pending',
                    verifiedAt: null,
                    periodStart: null,
                    periodEnd: null,
                    expiresAt: null,
                    cancelledAt: null,
                    failureReason: null,
                    createdAt: new Date(),
                },
            },
            { upsert: true }
        );

        res.status(201).json({
            success: true,
            data: { checkoutUrl: session.url, sessionId: session.id },
        });
    } catch (err) {
        next(err);
    }
});

// Success-page payment verification (fallback/co-ordination with the
// webhook). The session is ALWAYS re-retrieved from Stripe with the
// server secret and verified server-side; the frontend's claim is never
// trusted. Ownership is bound three ways: the pending transaction we
// created for this session must belong to the authenticated vendor, the
// Stripe session metadata vendor_id must match, and activation goes
// through the same idempotent service as the webhook.
router.post('/vendor/subscription/verify-checkout-session', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
        if (!/^cs_[A-Za-z0-9_]{10,120}$/.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'A valid Checkout Session ID is required.', code: 'INVALID_SESSION_ID', paymentStatus: 'failed' });
        }
        const user = await userCollection().findOne({ _id: toObjectId(req.auth.userId) });
        if (!user) throw new SubError(404, 'Vendor account not found.');
        await syncExpiredPremium(user);

        const txn = await txns().findOne({ stripeSessionId: sessionId });
        if (!txn) {
            return res.status(404).json({ success: false, error: 'Checkout session not found for this account.', code: 'SESSION_NOT_FOUND', paymentStatus: 'failed' });
        }
        if (String(txn.vendorId) !== String(user._id)) {
            console.error(`Verify endpoint: vendor ${String(user._id)} attempted to verify session owned by another vendor`);
            return res.status(403).json({ success: false, error: 'This checkout session does not belong to your account.', code: 'SESSION_NOT_OWNED', paymentStatus: 'failed' });
        }

        const payloadFor = async (paymentStatus) => {
            const fresh = (await userCollection().findOne({ _id: user._id })) ?? user;
            await syncExpiredPremium(fresh);
            const latest = await latestTransaction(user._id);
            return { ...subscriptionPayload(fresh, latest), paymentStatus };
        };

        // Already activated (webhook won the race): just report status.
        if (txn.status === 'paid' && isPremiumActive(user)) {
            return res.json({ success: true, data: await payloadFor('paid') });
        }

        const stripe = getStripe();
        let session;
        try {
            session = await stripe.checkout.sessions.retrieve(sessionId);
        } catch {
            // Transient Stripe/network error: frontend may retry polling.
            return res.status(502).json({ success: false, error: 'Could not reach Stripe to verify payment yet.', code: 'STRIPE_UNAVAILABLE', paymentStatus: 'pending' });
        }

        if (session.mode === 'subscription') {
            await handleSubscriptionCheckout({ id: null, created: session.created }, session, user);
            const data = await payloadFor(isPremiumActive(user) ? 'paid' : 'pending');
            return res.json({ success: true, data });
        }

        const verification = await verifyOneTimeCheckoutSession(session, user, { checkLineItems: true });
        if (!verification.ok) {
            await recordUnverifiedSession(session, user, verification, null);
            if (verification.reason === 'unpaid') {
                return res.json({ success: true, data: await payloadFor('pending') });
            }
            const statusCode = verification.reason === 'vendorMismatch' ? 403 : 409;
            return res.status(statusCode).json({
                success: false,
                error: verification.failureReason,
                code: 'PAYMENT_NOT_VERIFIED',
                paymentStatus: 'failed',
            });
        }

        await activatePremiumForOneTimePayment({
            session,
            vendor: user,
            verification,
            verifiedAt: new Date(),
            eventId: null,
        });
        return res.json({ success: true, data: await payloadFor('paid') });
    } catch (err) {
        next(err);
    }
});

router.patch('/vendor/subscription/cancel', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const user = await userCollection().findOne({ _id: toObjectId(req.auth.userId) });
        if (!user) throw new SubError(404, 'Vendor account not found.');
        await syncExpiredPremium(user);
        if (!isPremiumActive(user)) {
            throw new SubError(409, 'Premium access is not currently active.');
        }
        const now = new Date();
        if (user.stripeSubscriptionId) {
            // Recurring subscription: cancel at period end through Stripe.
            // Premium stays active until the verified period end; the
            // subscription.deleted webhook (or expiry sync) returns the
            // vendor to Free at that point.
            const stripe = getStripe();
            let sub;
            try {
                sub = await stripe.subscriptions.retrieve(user.stripeSubscriptionId);
            } catch {
                throw new SubError(502, 'Could not reach Stripe to cancel the subscription. Please try again.');
            }
            const ownsSub =
                sub.metadata?.vendor_id === String(user._id) ||
                (user.stripeCustomerId && sub.customer === user.stripeCustomerId);
            if (!ownsSub) throw new SubError(403, 'This Stripe subscription does not belong to your account.');
            await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
            await userCollection().updateOne(
                { _id: user._id },
                { $set: { premiumCancelledAt: now, stripeSubscriptionStatus: sub.status } }
            );
        } else {
            // One-time paid entitlement: no Stripe Subscription exists to
            // cancel, so access ends immediately (the underlying payment
            // record stays "paid"; no automatic refund is issued).
            await userCollection().updateOne(
                { _id: user._id },
                { $set: { subscriptionPlan: 'free', premiumCancelledAt: now } }
            );
        }
        // NOTE: the underlying $20 payment/transaction stays "paid".
        // Cancelling access does not refund the payment.
        const fresh = await userCollection().findOne({ _id: user._id });
        const latest = await latestTransaction(user._id);
        res.json({ success: true, data: subscriptionPayload(fresh, latest) });
    } catch (err) {
        next(err);
    }
});

// -- Stripe webhook (mounted BEFORE express.json() in index.js) -------------

async function recordTransaction(rawFields, eventId) {
    // Unique sparse indexes must never see explicit nulls (null is an
    // indexed value): omit absent unique identifiers entirely.
    const fields = { ...rawFields };
    for (const key of ['stripeSessionId', 'stripeInvoiceId']) {
        if (fields[key] == null) delete fields[key];
    }
    const bySession = fields.stripeSessionId
        ? await txns().findOne({ stripeSessionId: fields.stripeSessionId })
        : null;
    if (bySession) {
        const update = { ...fields };
        if (eventId) update.stripeEventId = eventId;
        await txns().updateOne(
            { _id: bySession._id },
            { $set: update }
        );
        return txns().findOne({ _id: bySession._id });
    }
    try {
        const doc = { createdAt: new Date(), ...fields };
        if (eventId) doc.stripeEventId = eventId;
        const { insertedId } = await txns().insertOne(doc);
        return txns().findOne({ _id: insertedId });
    } catch (err) {
        if (err.code === 11000) {
            // Concurrent/duplicate delivery: return the existing record.
            return fields.stripeSessionId
                ? txns().findOne({ stripeSessionId: fields.stripeSessionId })
                : null;
        }
        throw err;
    }
}

// -- Recurring-subscription lifecycle (used when the configured Price is
// recurring; inert for the current one-time Price). Authoritative state is
// always re-retrieved from Stripe; event payloads are only a fallback for
// signed test events Stripe cannot look up.

function subscriptionPeriod(sub, field) {
    if (!sub) return null;
    const sec = sub[field] ?? sub.items?.data?.[0]?.[field];
    return typeof sec === 'number' ? new Date(sec * 1000) : null;
}

async function retrieveSubscription(subscriptionId) {
    if (!subscriptionId) return null;
    try {
        return await getStripe().subscriptions.retrieve(subscriptionId);
    } catch {
        return null;
    }
}

async function findVendorForSubscription(sub, customerId, subscriptionId) {
    const vendorId = sub?.metadata?.vendor_id;
    if (vendorId && ObjectId.isValid(String(vendorId))) {
        const byId = await userCollection().findOne({ _id: toObjectId(vendorId) });
        if (byId) return byId;
    }
    const customer = sub?.customer || customerId;
    if (customer) {
        const byCustomer = await userCollection().findOne({ stripeCustomerId: customer });
        if (byCustomer) return byCustomer;
        const txn = await txns().findOne({ stripeCustomerId: customer });
        if (txn) return userCollection().findOne({ _id: txn.vendorId });
    }
    if (subscriptionId) {
        const bySub = await userCollection().findOne({ stripeSubscriptionId: subscriptionId });
        if (bySub) return bySub;
        const txn = await txns().findOne({ stripeSubscriptionId: subscriptionId });
        if (txn) return userCollection().findOne({ _id: txn.vendorId });
    }
    return null;
}

async function syncRecurringSubscription(vendor, sub) {
    if (!vendor || !sub) return null;
    const periodEnd = subscriptionPeriod(sub, 'current_period_end');
    const now = new Date();
    const eligible = (sub.status === 'active' || sub.status === 'trialing')
        && (!periodEnd || periodEnd > now);
    const terminal = ['canceled', 'incomplete_expired', 'unpaid'].includes(sub.status);
    const cancelledAt = sub.cancel_at_period_end
        ? (vendor.premiumCancelledAt ?? now)
        : (sub.canceled_at ? new Date(sub.canceled_at * 1000) : null);
    const fields = {
        stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? vendor.stripeCustomerId ?? null,
        stripeSubscriptionId: sub.id,
        stripeSubscriptionStatus: sub.status,
    };
    if (eligible || (!terminal && periodEnd && periodEnd > now)) {
        // Active/trialing, or past_due/incomplete still inside the paid
        // period: Premium remains until the verified period end only.
        await userCollection().updateOne(
            { _id: vendor._id },
            {
                $set: {
                    ...fields,
                    subscriptionPlan: 'premium',
                    subscriptionExpiresAt: periodEnd ?? vendor.subscriptionExpiresAt ?? null,
                    premiumCancelledAt: cancelledAt,
                },
                $unset: { checkoutReservation: '' },
            }
        );
    } else {
        await userCollection().updateOne(
            { _id: vendor._id },
            {
                $set: {
                    ...fields,
                    subscriptionPlan: 'free',
                    premiumCancelledAt: cancelledAt,
                    ...(periodEnd ? { subscriptionExpiresAt: periodEnd } : {}),
                },
                $unset: { checkoutReservation: '' },
            }
        );
    }
    return periodEnd;
}

async function handleSubscriptionCheckout(event, eventSession, vendor) {
    const stripe = getStripe();
    let session = eventSession;
    try {
        session = await stripe.checkout.sessions.retrieve(eventSession.id);
    } catch {
        session = eventSession;
    }
    const subscriptionId = typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;
    let sub = await retrieveSubscription(subscriptionId);
    if (!sub && typeof session.subscription === 'object' && session.subscription?.id) {
        sub = session.subscription; // expanded object in a signed test event
    }
    const verifiedAt = new Date((event.created ?? Date.now() / 1000) * 1000);
    const periodEnd = sub ? subscriptionPeriod(sub, 'current_period_end') : null;
    const eligible = !!sub && (sub.status === 'active' || sub.status === 'trialing');
    const paid = session.payment_status === 'paid';
    await recordTransaction(
        {
            vendorId: vendor._id,
            plan: 'premium',
            amount: typeof session.amount_total === 'number' ? session.amount_total / 100 : null,
            currency: session.currency ?? 'usd',
            stripeSessionId: session.id,
            stripeSubscriptionId: sub?.id ?? subscriptionId ?? null,
            stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null,
            stripeCustomerId: typeof session.customer === 'string' ? session.customer : session.customer?.id ?? sub?.customer ?? null,
            stripeInvoiceId: typeof sub?.latest_invoice === 'string' ? sub.latest_invoice : sub?.latest_invoice?.id ?? null,
            status: paid && eligible ? 'paid' : 'pending',
            verifiedAt: paid && eligible ? verifiedAt : null,
            periodStart: subscriptionPeriod(sub, 'current_period_start'),
            periodEnd,
            expiresAt: paid && eligible ? periodEnd : null,
            failureReason: paid && eligible ? null : 'Subscription payment not yet confirmed active',
        },
        event.id
    );
    if (sub) await syncRecurringSubscription(vendor, sub);
}

async function handleSubscriptionEvent(event) {
    const eventSub = event.data.object;
    const sub = (await retrieveSubscription(eventSub.id)) ?? eventSub;
    const vendor = await findVendorForSubscription(sub, sub.customer, sub.id);
    if (!vendor) {
        console.error(`Webhook ${event.id}: subscription event without identifiable vendor, ignoring`);
        return;
    }
    await syncRecurringSubscription(vendor, sub);
}

function invoiceSubscriptionId(invoice) {
    const raw = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
    return typeof raw === 'string' ? raw : raw?.id ?? null;
}

async function handleInvoiceEvent(event, paid) {
    const invoice = event.data.object;
    const subscriptionId = invoiceSubscriptionId(invoice);
    const sub = (await retrieveSubscription(subscriptionId))
        ?? (subscriptionId ? { id: subscriptionId, customer: invoice.customer, status: paid ? 'active' : 'past_due' } : null);
    const vendor = await findVendorForSubscription(sub, invoice.customer, subscriptionId);
    if (!vendor) {
        console.error(`Webhook ${event.id}: invoice event without identifiable vendor, ignoring`);
        return;
    }
    const periodEnd = sub ? subscriptionPeriod(sub, 'current_period_end') : null;
    const verifiedAt = new Date((event.created ?? Date.now() / 1000) * 1000);
    const fields = {
        vendorId: vendor._id,
        plan: 'premium',
        amount: ((paid ? invoice.amount_paid : invoice.amount_due) ?? 0) / 100,
        currency: invoice.currency ?? 'usd',
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id ?? null,
        stripeInvoiceId: invoice.id,
        status: paid ? 'paid' : 'failed',
        verifiedAt: paid ? verifiedAt : null,
        periodStart: sub ? subscriptionPeriod(sub, 'current_period_start') : null,
        periodEnd,
        expiresAt: paid ? periodEnd : null,
        failureReason: paid ? null : invoice.failure_reason ?? 'Recurring invoice payment failed',
    };
    let existing = invoice.id ? await txns().findOne({ stripeInvoiceId: invoice.id }) : null;
    if (!existing && subscriptionId && periodEnd) {
        existing = await txns().findOne({
            vendorId: vendor._id,
            stripeSubscriptionId: subscriptionId,
            periodEnd,
        });
    }
    if (existing) {
        if (!(existing.status === 'paid' && !paid)) {
            await txns().updateOne(
                { _id: existing._id },
                { $set: { ...fields, stripeEventId: event.id } }
            );
        }
    } else {
        await txns().insertOne({ createdAt: new Date(), ...fields, stripeEventId: event.id });
    }
    if (sub) await syncRecurringSubscription(vendor, sub);
}

// ---------------------------------------------------------------------------
// Shared one-time payment verification + activation. Used by BOTH the
// Stripe webhook (primary) and the authenticated success-page verify
// endpoint (fallback when the webhook is delayed/racing the redirect).
// Both paths must produce exactly one entitlement: activation claims the
// transaction atomically (pending -> paid) before updating the user, and
// a retry that finds the transaction already paid only re-applies the
// same user fields (self-heals a partial failure) without extending expiry.
// ---------------------------------------------------------------------------

function sessionCustomerId(session) {
    return typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null;
}
function sessionPaymentIntentId(session) {
    return typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id ?? null;
}

async function verifyOneTimeCheckoutSession(session, vendor, { checkLineItems }) {
    const price = await getConfiguredPrice().catch(() => null);
    const expectedAmount = price?.unit_amount ?? 2000;
    const expectedCurrency = price?.currency ?? 'usd';
    const fail = (reason, failureReason) => ({ ok: false, reason, failureReason, price, expectedAmount, expectedCurrency });

    if (session.mode !== 'payment') {
        return fail('modeMismatch', `Unexpected checkout mode: ${session.mode}`);
    }
    if (session.metadata?.vendor_id && String(session.metadata.vendor_id) !== String(vendor._id)) {
        return fail('vendorMismatch', 'Checkout session vendor mismatch');
    }
    if (checkLineItems) {
        try {
            const lines = await getStripe().checkout.sessions.listLineItems(session.id, { limit: 10 });
            const hasExpectedPrice = lines.data.some(
                (li) => li.price?.id === getPremiumPriceId() && (li.quantity ?? 1) === 1
            );
            if (!hasExpectedPrice) {
                return fail('priceMismatch', 'Checkout price does not match the configured Premium price');
            }
        } catch {
            // fall through to amount checks below
        }
    }
    if (session.payment_status !== 'paid') {
        return fail('unpaid', 'Payment not completed');
    }
    if (session.amount_total !== expectedAmount || session.currency !== expectedCurrency) {
        return fail('amountMismatch', 'Amount verification pending');
    }
    return { ok: true, price, expectedAmount, expectedCurrency };
}

async function recordUnverifiedSession(session, vendor, verification, eventId) {
    await recordTransaction(
        {
            vendorId: vendor._id,
            plan: 'premium',
            amount: verification.expectedAmount / 100,
            currency: verification.expectedCurrency,
            stripeSessionId: session.id,
            stripeSubscriptionId: null,
            stripePaymentIntentId: sessionPaymentIntentId(session),
            stripeCustomerId: sessionCustomerId(session),
            status: 'pending',
            verifiedAt: null,
            periodStart: null,
            periodEnd: null,
            expiresAt: null,
            failureReason: verification.failureReason,
        },
        eventId
    );
}

async function activatePremiumForOneTimePayment({ session, vendor, verification, verifiedAt, eventId }) {
    const { expectedAmount, expectedCurrency } = verification;
    const customerId = sessionCustomerId(session);
    const paidFields = {
        vendorId: vendor._id,
        plan: 'premium',
        amount: expectedAmount / 100,
        currency: expectedCurrency,
        stripeSessionId: session.id,
        stripeSubscriptionId: null,
        stripePaymentIntentId: sessionPaymentIntentId(session),
        stripeCustomerId: customerId,
        status: 'paid',
        verifiedAt,
        periodStart: verifiedAt,
    };

    // Re-read current state: a webhook retry or a racing success-page
    // verify may already have completed activation (or half of it).
    const currentVendor = (await userCollection().findOne({ _id: vendor._id })) ?? vendor;
    let existingTxn = await txns().findOne({ stripeSessionId: session.id });

    if (existingTxn?.status === 'paid' && existingTxn.expiresAt) {
        // Already claimed: re-apply the same entitlement (self-heal a
        // partial failure where the user update previously failed) and
        // return the ORIGINAL expiry — never extend it again.
        await userCollection().updateOne(
            { _id: currentVendor._id },
            {
                $set: {
                    subscriptionPlan: 'premium',
                    subscriptionExpiresAt: existingTxn.expiresAt,
                    premiumCancelledAt: null,
                    stripeCustomerId: customerId ?? currentVendor.stripeCustomerId ?? null,
                },
                $unset: { checkoutReservation: '' },
            }
        );
        return { expiresAt: existingTxn.expiresAt, alreadyPaid: true };
    }

    // A different paid session while Premium is already active: keep the
    // original expiry, flag the financial record for admin review.
    const alreadyActiveOtherSession =
        isPremiumActive(currentVendor) &&
        currentVendor.subscriptionExpiresAt &&
        new Date(currentVendor.subscriptionExpiresAt).getTime() > verifiedAt.getTime();
    const expiresAt = alreadyActiveOtherSession
        ? new Date(currentVendor.subscriptionExpiresAt)
        : premiumExpiresAt(verifiedAt);

    const claimedFields = {
        ...paidFields,
        periodEnd: expiresAt,
        expiresAt,
        failureReason: null,
        ...(alreadyActiveOtherSession
            ? { requiresReview: true, reviewReason: 'Duplicate paid checkout while Premium already active' }
            : {}),
        ...(eventId ? { stripeEventId: eventId } : {}),
    };

    if (existingTxn) {
        // Atomic claim: only the caller whose update matches a not-yet-paid
        // transaction proceeds to update the user. The loser re-reads the
        // paid transaction and returns its expiry.
        const claim = await txns().updateOne(
            { _id: existingTxn._id, status: { $ne: 'paid' } },
            { $set: claimedFields }
        );
        if (claim.matchedCount === 0) {
            const raced = await txns().findOne({ stripeSessionId: session.id });
            if (raced?.status === 'paid' && raced.expiresAt) {
                return { expiresAt: raced.expiresAt, alreadyPaid: true };
            }
            throw new Error('Concurrent payment activation conflict; retry will reconcile.');
        }
    } else {
        await recordTransaction(claimedFields, eventId);
    }

    await userCollection().updateOne(
        { _id: currentVendor._id },
        {
            $set: {
                subscriptionPlan: 'premium',
                subscriptionExpiresAt: expiresAt,
                premiumCancelledAt: null,
                stripeCustomerId: customerId,
            },
            $unset: { checkoutReservation: '' },
        }
    );
    return { expiresAt, alreadyPaid: false };
}

async function handleCheckoutCompleted(event) {
    const stripe = getStripe();
    const eventSession = event.data.object;
    const vendorId = eventSession.metadata?.vendor_id || eventSession.metadata?.vendorId;
    if (!vendorId || !ObjectId.isValid(String(vendorId))) {
        console.error(`Webhook ${event.id}: checkout session without valid vendor metadata, ignoring`);
        return;
    }
    const vendor = await userCollection().findOne({ _id: toObjectId(vendorId) });
    if (!vendor) {
        console.error(`Webhook ${event.id}: vendor ${vendorId} not found, ignoring`);
        return;
    }
    if (vendor.role !== 'vendor') {
        console.error(`Webhook ${event.id}: metadata vendor ${vendorId} is not a vendor account (role=${vendor.role}), ignoring`);
        return;
    }

    if (eventSession.mode === 'subscription') {
        await handleSubscriptionCheckout(event, eventSession, vendor);
        return;
    }

    // Authoritative session data when Stripe has the session. A paid
    // signature-valid event for a session Stripe reports as unpaid is
    // NOT activation-worthy. (Retrieval can only fail for synthetic
    // test events signed with the local test secret.)
    let session = eventSession;
    let retrieved = false;
    try {
        session = await stripe.checkout.sessions.retrieve(eventSession.id);
        retrieved = true;
    } catch {
        session = eventSession;
    }

    const verification = await verifyOneTimeCheckoutSession(session, vendor, { checkLineItems: retrieved });
    if (!verification.ok) {
        console.error(`Webhook ${event.id}: ${verification.failureReason} on session ${eventSession.id}`);
        await recordUnverifiedSession(session, vendor, verification, event.id);
        return;
    }
    await activatePremiumForOneTimePayment({
        session,
        vendor,
        verification,
        verifiedAt: new Date((event.created ?? Date.now() / 1000) * 1000),
        eventId: event.id,
    });
}

async function handleCheckoutExpired(event) {
    const session = event.data.object;
    const vendorId = session.metadata?.vendor_id;
    const existing = session.id ? await txns().findOne({ stripeSessionId: session.id }) : null;
    if (existing) {
        if (existing.status !== 'paid') {
            await txns().updateOne(
                { _id: existing._id },
                { $set: { status: 'expired', stripeEventId: event.id } }
            );
        }
        return;
    }
    if (vendorId && ObjectId.isValid(String(vendorId))) {
        const price = await getConfiguredPrice().catch(() => null);
        await recordTransaction(
            {
                vendorId: toObjectId(vendorId),
                plan: 'premium',
                amount: price?.unit_amount ? price.unit_amount / 100 : null,
                currency: price?.currency ?? 'usd',
                stripeSessionId: session.id,
                stripeSubscriptionId: null,
                stripePaymentIntentId: null,
                stripeCustomerId: typeof session.customer === 'string' ? session.customer : null,
                stripeInvoiceId: null,
                status: 'expired',
                verifiedAt: null,
                periodStart: null,
                periodEnd: null,
                expiresAt: null,
                failureReason: 'Checkout session expired before payment',
            },
            event.id
        );
    }
}

async function handleAsyncPaymentFailed(event) {
    const session = event.data.object;
    const existing = session.id ? await txns().findOne({ stripeSessionId: session.id }) : null;
    if (existing && existing.status !== 'paid') {
        await txns().updateOne(
            { _id: existing._id },
            { $set: { status: 'failed', failureReason: 'Asynchronous payment failed', stripeEventId: event.id } }
        );
    }
}

async function handleChargeRefunded(event) {
    const charge = event.data.object;
    const paymentIntentId = charge.payment_intent;
    if (!paymentIntentId) return;
    const txn = await txns().findOne({ stripePaymentIntentId: paymentIntentId });
    if (!txn) {
        console.error(`Webhook ${event.id}: refund for unknown payment intent, ignoring`);
        return;
    }
    const fullRefund = charge.amount > 0 && (charge.amount_refunded ?? 0) >= charge.amount;
    await txns().updateOne(
        { _id: txn._id },
        {
            $set: {
                status: fullRefund ? 'refunded' : 'partially_refunded',
                refundedAmount: (charge.amount_refunded ?? 0) / 100,
                stripeEventId: event.id,
            },
        }
    );
    if (fullRefund) {
        // Revoke Premium unless a LATER paid entitlement supersedes this
        // refunded one (an earlier, already-cancelled payment must not
        // keep access alive).
        const otherPaid = await txns().findOne({
            vendorId: txn.vendorId,
            _id: { $ne: txn._id },
            status: 'paid',
            expiresAt: { $gt: txn.expiresAt ?? new Date(0) },
        });
        if (!otherPaid) {
            await userCollection().updateOne(
                { _id: txn.vendorId },
                { $set: { subscriptionPlan: 'free', premiumRevokedAt: new Date() } }
            );
        }
    }
}

export async function stripeWebhookHandler(req, res) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!secret) {
        console.error('STRIPE_WEBHOOK_SECRET is not configured');
        return res.status(500).json({ success: false, error: 'Webhook is not configured' });
    }
    const signature = req.headers['stripe-signature'];
    if (!signature) {
        return res.status(400).json({ success: false, error: 'Missing Stripe signature' });
    }
    let event;
    try {
        event = getStripe().webhooks.constructEvent(req.body, signature, secret);
    } catch {
        return res.status(400).json({ success: false, error: 'Invalid Stripe signature' });
    }

    try {
        switch (event.type) {
            case 'checkout.session.completed':
            case 'checkout.session.async_payment_succeeded':
                await handleCheckoutCompleted(event);
                break;
            case 'customer.subscription.updated':
            case 'customer.subscription.deleted':
                await handleSubscriptionEvent(event);
                break;
            case 'invoice.paid':
                await handleInvoiceEvent(event, true);
                break;
            case 'invoice.payment_failed':
                await handleInvoiceEvent(event, false);
                break;
            case 'checkout.session.expired':
                await handleCheckoutExpired(event);
                break;
            case 'checkout.session.async_payment_failed':
                await handleAsyncPaymentFailed(event);
                break;
            case 'charge.refunded':
                await handleChargeRefunded(event);
                break;
            default:
                break;
        }
        return res.json({ received: true });
    } catch (err) {
        console.error(`Webhook ${event.id} (${event.type}) processing failed:`, err.message);
        return res.status(500).json({ success: false, error: 'Webhook processing failed' });
    }
}

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
router.use((err, req, res, next) => {
    if (err instanceof SubError) {
        return res.status(err.status).json({ success: false, error: err.message });
    }
    console.error('Subscription API error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

export default router;
