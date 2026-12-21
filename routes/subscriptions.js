import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { getDb } from '../db.js';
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
        txns().createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
        txns().createIndex({ stripeEventId: 1 }, { unique: true, sparse: true }),
        txns().createIndex({ stripePaymentIntentId: 1 }, { sparse: true }),
    ]);
}

// Persist the free-plan transition once an entitlement has expired.
export async function syncExpiredPremium(user) {
    if (user?.subscriptionPlan === 'premium' && user.subscriptionExpiresAt
        && new Date(user.subscriptionExpiresAt).getTime() <= Date.now()) {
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
        stripeSubscriptionId: null,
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
    if (isPremiumActive(user)) return 'active';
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
        latestTransaction: latestTxn ? serializeTxn(latestTxn) : null,
    };
}

// -- Vendor subscription APIs ------------------------------------------------

const vendorOnly = [requireAuth, requireRole('vendor')];

router.get('/vendor/subscription', ...vendorOnly, async (req, res, next) => {
    try {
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
        const user = await userCollection().findOne({ _id: toObjectId(req.auth.userId) });
        if (!user) throw new SubError(404, 'Vendor account not found.');
        await syncExpiredPremium(user);
        if (isPremiumActive(user)) {
            throw new SubError(409, 'Premium is already active for this vendor account.');
        }

        const price = await getConfiguredPrice();
        // Adapted model guard: ONLY the existing one-time price is used.
        // A recurring price here would be a configuration mismatch.
        if (!price.active || price.type !== 'one_time') {
            console.error(`Premium price ${price.id} is not an active one-time price (type=${price.type}, active=${price.active})`);
            throw new SubError(500, 'Premium payments are not configured correctly. Please contact support.');
        }

        const stripe = getStripe();
        const frontend = getFrontendUrl();
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            line_items: [{ price: price.id, quantity: 1 }],
            success_url: `${frontend}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${frontend}/payment/cancel`,
            customer_email: user.email,
            metadata: { vendor_id: String(user._id), plan: 'premium_one_year' },
            payment_intent_data: { metadata: { vendor_id: String(user._id) } },
        });

        await txns().updateOne(
            { stripeSessionId: session.id },
            {
                $setOnInsert: {
                    vendorId: user._id,
                    plan: 'premium',
                    amount: price.unit_amount !== null ? price.unit_amount / 100 : null,
                    currency: price.currency,
                    stripeSessionId: session.id,
                    stripeSubscriptionId: null,
                    // stripePaymentIntentId / stripeEventId intentionally
                    // OMITTED (not null): sparse unique indexes must not
                    // index pending records that lack them yet.
                    stripeCustomerId: session.customer ?? null,
                    stripeInvoiceId: null,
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

router.patch('/vendor/subscription/cancel', ...vendorOnly, async (req, res, next) => {
    try {
        const user = await userCollection().findOne({ _id: toObjectId(req.auth.userId) });
        if (!user) throw new SubError(404, 'Vendor account not found.');
        await syncExpiredPremium(user);
        if (!isPremiumActive(user)) {
            throw new SubError(409, 'Premium access is not currently active.');
        }
        const now = new Date();
        await userCollection().updateOne(
            { _id: user._id },
            { $set: { subscriptionPlan: 'free', premiumCancelledAt: now } }
        );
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

async function recordTransaction(fields, eventId) {
    const bySession = fields.stripeSessionId
        ? await txns().findOne({ stripeSessionId: fields.stripeSessionId })
        : null;
    if (bySession) {
        await txns().updateOne(
            { _id: bySession._id },
            { $set: { ...fields, stripeEventId: eventId ?? bySession.stripeEventId ?? null } }
        );
        return txns().findOne({ _id: bySession._id });
    }
    try {
        const { insertedId } = await txns().insertOne({ createdAt: new Date(), ...fields, stripeEventId: eventId ?? null });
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

    const price = await getConfiguredPrice().catch(() => null);
    const expectedAmount = price?.unit_amount ?? 2000;
    const expectedCurrency = price?.currency ?? 'usd';

    if (retrieved) {
        try {
            const lines = await stripe.checkout.sessions.listLineItems(eventSession.id, { limit: 10 });
            const hasExpectedPrice = lines.data.some(
                (li) => li.price?.id === getPremiumPriceId() && (li.quantity ?? 1) === 1
            );
            if (!hasExpectedPrice) {
                console.error(`Webhook ${event.id}: price mismatch on session ${eventSession.id}`);
                return;
            }
        } catch {
            // fall through to amount checks below
        }
    }

    const paymentIntentId =
        typeof session.payment_intent === 'string'
            ? session.payment_intent
            : session.payment_intent?.id ?? null;
    const verifiedAt = new Date((event.created ?? Date.now() / 1000) * 1000);
    const expiresAt = premiumExpiresAt(verifiedAt);

    if (session.payment_status !== 'paid' || session.amount_total !== expectedAmount || session.currency !== expectedCurrency) {
        await recordTransaction(
            {
                vendorId: vendor._id,
                plan: 'premium',
                amount: expectedAmount / 100,
                currency: expectedCurrency,
                stripeSessionId: session.id,
                stripeSubscriptionId: null,
                stripePaymentIntentId: paymentIntentId,
                stripeCustomerId: typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null,
                stripeInvoiceId: null,
                status: 'pending',
                verifiedAt: null,
                periodStart: null,
                periodEnd: null,
                expiresAt: null,
                failureReason: session.payment_status !== 'paid' ? 'Payment not completed' : 'Amount verification pending',
            },
            event.id
        );
        return;
    }

    const txn = await recordTransaction(
        {
            vendorId: vendor._id,
            plan: 'premium',
            amount: expectedAmount / 100,
            currency: expectedCurrency,
            stripeSessionId: session.id,
            stripeSubscriptionId: null,
            stripePaymentIntentId: paymentIntentId,
            stripeCustomerId: typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null,
            stripeInvoiceId: null,
            status: 'paid',
            verifiedAt,
            periodStart: verifiedAt,
            periodEnd: expiresAt,
            expiresAt,
            failureReason: null,
        },
        event.id
    );
    void txn;

    await userCollection().updateOne(
        { _id: vendor._id },
        {
            $set: {
                subscriptionPlan: 'premium',
                subscriptionExpiresAt: expiresAt,
                premiumCancelledAt: null,
                stripeCustomerId: typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null,
            },
        }
    );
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
                await handleCheckoutCompleted(event);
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
