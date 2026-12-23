import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { connectToMongoDB, getDb } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

// Admin APIs (Phase 5). Read-only for finances: there is deliberately NO
// endpoint that mutates transaction/payment status or user roles.

class AdminError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const router = Router();
const adminOnly = [requireAuth, requireRole('admin')];
const userCollection = () => getDb().collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user');
const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parsePagination(query) {
    const page = Number.parseInt(query.page ?? '1', 10);
    const limit = Number.parseInt(query.limit ?? '20', 10);
    if (!Number.isInteger(page) || page < 1) throw new AdminError(400, 'Invalid page parameter.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new AdminError(400, 'Invalid limit parameter (1-50).');
    return { page, limit, skip: (page - 1) * limit };
}

// Explicit safe projection — never return the full Better Auth document.
const USER_PROJECTION = {
    _id: 1, name: 1, email: 1, image: 1, role: 1, isBlocked: 1,
    businessName: 1, subscriptionPlan: 1, subscriptionExpiresAt: 1, createdAt: 1,
};

function serializeUser(doc) {
    const expired =
        doc.subscriptionPlan === 'premium' &&
        doc.subscriptionExpiresAt &&
        new Date(doc.subscriptionExpiresAt).getTime() <= Date.now();
    return {
        id: String(doc._id),
        name: doc.name ?? null,
        email: doc.email ?? null,
        image: doc.image ?? null,
        role: doc.role ?? null,
        isBlocked: doc.isBlocked === true,
        businessName: doc.businessName ?? null,
        subscriptionPlan: expired ? 'free' : (doc.subscriptionPlan ?? 'free'),
        storedSubscriptionPlan: doc.subscriptionPlan ?? 'free',
        subscriptionExpiresAt: doc.subscriptionExpiresAt ?? null,
        createdAt: doc.createdAt ?? null,
    };
}

router.get('/admin/dashboard/stats', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const users = userCollection();
        const items = getDb().collection('menuItems');
        const transactions = getDb().collection('transactions');
        const [totalUsers, totalVendors, totalCustomers, totalAdmins, totalMenuItems, pendingMenuItems, totalTransactions] =
            await Promise.all([
                users.countDocuments({}),
                users.countDocuments({ role: 'vendor' }),
                users.countDocuments({ role: 'customer' }),
                users.countDocuments({ role: 'admin' }),
                items.countDocuments({}),
                items.countDocuments({ status: 'pending' }),
                transactions.countDocuments({}),
            ]);
        const [menuApproved, menuRejected, menuInactive, txnPaid, txnPending, txnFailed, txnExpired, txnRefunded] =
            await Promise.all([
                items.countDocuments({ status: 'approved' }),
                items.countDocuments({ status: 'rejected' }),
                items.countDocuments({ status: 'inactive' }),
                transactions.countDocuments({ status: 'paid' }),
                transactions.countDocuments({ status: 'pending' }),
                transactions.countDocuments({ status: 'failed' }),
                transactions.countDocuments({ status: 'expired' }),
                transactions.countDocuments({ status: { $in: ['refunded', 'partially_refunded'] } }),
            ]);
        res.json({
            success: true,
            data: {
                totalUsers, totalVendors, totalCustomers, totalAdmins, totalMenuItems, pendingMenuItems, totalTransactions,
                usersByRole: { customer: totalCustomers, vendor: totalVendors, admin: totalAdmins },
                menuByStatus: { pending: pendingMenuItems, approved: menuApproved, rejected: menuRejected, inactive: menuInactive },
                transactionsByStatus: { paid: txnPaid, pending: txnPending, failed: txnFailed, expired: txnExpired, refunded: txnRefunded },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/admin/users', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const { page, limit, skip } = parsePagination(req.query);
        const filter = {};
        if (req.query.role) {
            if (!['customer', 'vendor', 'admin'].includes(req.query.role)) {
                throw new AdminError(400, 'Invalid role filter.');
            }
            filter.role = req.query.role;
        }
        if (req.query.search?.trim()) {
            const pattern = new RegExp(escapeRegExp(req.query.search.trim().slice(0, 100)), 'i');
            filter.$or = [{ name: pattern }, { email: pattern }];
        }
        const [total, docs] = await Promise.all([
            userCollection().countDocuments(filter),
            userCollection().find(filter, { projection: USER_PROJECTION })
                .sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        ]);
        res.json({
            success: true,
            data: {
                users: docs.map(serializeUser),
                pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/admin/users/:id', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        if (!ObjectId.isValid(req.params.id)) throw new AdminError(404, 'User not found.');
        const doc = await userCollection().findOne(
            { _id: new ObjectId(req.params.id) },
            { projection: USER_PROJECTION }
        );
        if (!doc) throw new AdminError(404, 'User not found.');
        res.json({ success: true, data: { user: serializeUser(doc) } });
    } catch (err) {
        next(err);
    }
});

// Optional Block/Unblock (last line of defense is the Phase 2 auth
// middleware, which denies blocked users on every protected API).
router.patch('/admin/users/:id/block', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        if (typeof req.body?.isBlocked !== 'boolean') {
            throw new AdminError(400, 'isBlocked must be a boolean.');
        }
        if (!ObjectId.isValid(req.params.id)) throw new AdminError(404, 'User not found.');
        if (String(req.params.id) === String(req.auth.userId)) {
            throw new AdminError(400, 'You cannot block your own account.');
        }
        const target = await userCollection().findOne({ _id: new ObjectId(req.params.id) });
        if (!target) throw new AdminError(404, 'User not found.');
        if (target.role === 'admin') {
            throw new AdminError(403, 'Admin accounts cannot be blocked through this endpoint.');
        }
        await userCollection().updateOne(
            { _id: target._id },
            { $set: { isBlocked: req.body.isBlocked } }
        );
        const updated = await userCollection().findOne(
            { _id: target._id },
            { projection: USER_PROJECTION }
        );
        res.json({ success: true, data: { user: serializeUser(updated) } });
    } catch (err) {
        next(err);
    }
});

function serializeTxn(t, vendor) {
    return {
        id: String(t._id),
        vendorId: String(t.vendorId),
        vendor: vendor
            ? { id: String(vendor._id), name: vendor.name ?? null, email: vendor.email ?? null, businessName: vendor.businessName ?? null }
            : null,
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
        refundedAmount: t.refundedAmount ?? null,
        failureReason: t.failureReason ?? null,
        createdAt: t.createdAt ?? null,
    };
}

async function attachVendors(txnsList) {
    const ids = [...new Set(txnsList.map((t) => String(t.vendorId)))];
    if (!ids.length) return txnsList.map((t) => serializeTxn(t, null));
    const docs = await userCollection()
        .find({ _id: { $in: ids.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } },
            { projection: { _id: 1, name: 1, email: 1, businessName: 1 } })
        .toArray();
    const map = new Map(docs.map((d) => [String(d._id), d]));
    return txnsList.map((t) => serializeTxn(t, map.get(String(t.vendorId)) ?? null));
}

router.get('/admin/transactions', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const { page, limit, skip } = parsePagination(req.query);
        const filter = {};
        if (req.query.status) {
            if (!['pending', 'paid', 'failed', 'expired', 'refunded', 'partially_refunded'].includes(req.query.status)) {
                throw new AdminError(400, 'Invalid status filter.');
            }
            filter.status = req.query.status;
        }
        if (req.query.plan) filter.plan = req.query.plan;
        if (req.query.search?.trim()) {
            const pattern = new RegExp(escapeRegExp(req.query.search.trim().slice(0, 100)), 'i');
            const matching = await userCollection()
                .find({ $or: [{ name: pattern }, { email: pattern }] }, { projection: { _id: 1 } })
                .toArray();
            filter.$or = [
                { vendorId: { $in: matching.map((u) => u._id) } },
                { stripeSessionId: pattern },
                { stripePaymentIntentId: pattern },
            ];
        }
        const collection = getDb().collection('transactions');
        const [total, docs] = await Promise.all([
            collection.countDocuments(filter),
            collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        ]);
        res.json({
            success: true,
            data: {
                transactions: await attachVendors(docs),
                pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/admin/transactions/:id', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        if (!ObjectId.isValid(req.params.id)) throw new AdminError(404, 'Transaction not found.');
        const doc = await getDb().collection('transactions').findOne({ _id: new ObjectId(req.params.id) });
        if (!doc) throw new AdminError(404, 'Transaction not found.');
        const [serialized] = await attachVendors([doc]);
        res.json({ success: true, data: { transaction: serialized } });
    } catch (err) {
        next(err);
    }
});

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
router.use((err, req, res, next) => {
    if (err instanceof AdminError) {
        return res.status(err.status).json({ success: false, error: err.message });
    }
    console.error('Admin API error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

export default router;
