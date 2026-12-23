import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { connectToMongoDB, getDb } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

// ---------------------------------------------------------------------------
// PizzaHub order APIs (Phase 4)
// Statuses (official only): pending -> accepted | rejected | cancelled.
// - Customers create/view/cancel (pending only) their OWN orders.
// - Vendors accept/reject (pending only) orders for their OWN items.
// - Identity, vendor, item state are always derived server-side.
// - Duplicate active orders (same customer + item + delivery date) are
//   prevented atomically by a sparse unique index on `activeDuplicateKey`,
//   which exists only while an order is pending/accepted.
// No customer payment is involved (Stripe is for Vendor Premium only).
// ---------------------------------------------------------------------------

const STATUSES = ['pending', 'accepted', 'rejected', 'cancelled'];
const ACTIVE_STATUSES = ['pending', 'accepted'];

class OrderError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const router = Router();
const userCollectionName = () => process.env.AUTH_USER_COLLECTION?.trim() || 'user';

export async function ensureOrderIndexes() {
    const orders = getDb().collection('orders');
    await Promise.all([
        orders.createIndex({ customerId: 1, createdAt: -1 }),
        orders.createIndex({ vendorId: 1, status: 1, createdAt: -1 }),
        orders.createIndex({ vendorId: 1, createdAt: -1 }),
        // Atomic duplicate guard: only active orders carry the key.
        orders.createIndex({ activeDuplicateKey: 1 }, { unique: true, sparse: true }),
    ]);
}

const toObjectId = (value) =>
    value instanceof ObjectId || !ObjectId.isValid(String(value)) ? value : new ObjectId(String(value));

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parsePagination(query) {
    const page = Number.parseInt(query.page ?? '1', 10);
    const limit = Number.parseInt(query.limit ?? '12', 10);
    if (!Number.isInteger(page) || page < 1) throw new OrderError(400, 'Invalid page parameter.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new OrderError(400, 'Invalid limit parameter (1-50).');
    }
    return { page, limit, skip: (page - 1) * limit };
}

// Normalize any accepted date input to a UTC YYYY-MM-DD key.
// Date-only strings keep their calendar date; datetimes use their UTC date.
function normalizeDeliveryDate(input) {
    if (typeof input !== 'string' || !input.trim()) {
        throw new OrderError(400, 'Delivery date is required.');
    }
    const value = input.trim();
    let key;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        key = value;
    } else {
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) throw new OrderError(400, 'Delivery date is invalid.');
        key = parsed.toISOString().slice(0, 10);
    }
    const date = new Date(`${key}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== key) {
        throw new OrderError(400, 'Delivery date is invalid.');
    }
    const todayKey = new Date().toISOString().slice(0, 10);
    if (key < todayKey) throw new OrderError(400, 'Delivery date cannot be in the past.');
    return { key, date };
}

async function findUserById(id) {
    return getDb().collection(userCollectionName()).findOne({ _id: toObjectId(id) });
}

function safeUser(doc, { includeEmail = false } = {}) {
    if (!doc) return null;
    return {
        id: String(doc._id ?? doc.id ?? ''),
        name: doc.name ?? null,
        businessName: doc.businessName ?? null,
        image: doc.image ?? null,
        ...(includeEmail ? { email: doc.email ?? null } : {}),
        isPremium:
            doc.subscriptionPlan === 'premium' &&
            (!doc.subscriptionExpiresAt || new Date(doc.subscriptionExpiresAt).getTime() > Date.now()),
    };
}

async function serializeOrders(orders) {
    if (!orders.length) return [];
    const itemIds = [...new Set(orders.map((o) => String(o.itemId)))].map(toObjectId);
    const userIds = [...new Set(orders.flatMap((o) => [String(o.vendorId), String(o.customerId)]))].map(toObjectId);
    const [itemDocs, userDocs] = await Promise.all([
        getDb().collection('menuItems').find({ _id: { $in: itemIds } }).toArray(),
        getDb().collection(userCollectionName()).find({ _id: { $in: userIds } }).toArray(),
    ]);
    const itemMap = new Map(itemDocs.map((d) => [String(d._id), d]));
    const userMap = new Map(userDocs.map((d) => [String(d._id), d]));

    return orders.map((order) => {
        const item = itemMap.get(String(order.itemId)) ?? null;
        const vendorDoc = userMap.get(String(order.vendorId)) ?? null;
        const customerDoc = userMap.get(String(order.customerId)) ?? null;
        return {
            id: String(order._id),
            itemId: String(order.itemId),
            vendorId: String(order.vendorId),
            customerId: String(order.customerId),
            deliveryDate: order.deliveryDate ?? null,
            deliveryAddress: order.deliveryAddress,
            message: order.message ?? '',
            status: order.status,
            createdAt: order.createdAt ?? null,
            updatedAt: order.updatedAt ?? null,
            cancelledAt: order.cancelledAt ?? null,
            decidedAt: order.decidedAt ?? null,
            // Stored history for orders created after Phase 6. Legacy
            // orders without it get a timeline DERIVED only from their
            // existing timestamps (nothing invented); the source is
            // flagged so the UI can say historical detail is limited.
            statusHistory: effectiveStatusHistory(order),
            statusHistorySource: Array.isArray(order.statusHistory) && order.statusHistory.length ? 'stored' : 'derived',
            item: item
                ? {
                      id: String(item._id),
                      itemName: item.itemName,
                      category: item.category,
                      price: item.price,
                      location: item.location,
                      images: item.images ?? [],
                      status: item.status,
                      isAvailable: item.isAvailable === true,
                  }
                : order.itemSnapshot
                  ? { ...order.itemSnapshot, id: String(order.itemId), status: null, isAvailable: null }
                  : null,
            vendor: vendorDoc
                ? safeUser(vendorDoc)
                : order.vendorSnapshot
                  ? { ...order.vendorSnapshot, id: String(order.vendorId) }
                  : null,
            customer: customerDoc ? safeUser(customerDoc, { includeEmail: true }) : null,
        };
    });
}

function effectiveStatusHistory(order) {
    const stored = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    const events = stored.map((e) => ({
        status: e.status,
        changedAt: e.changedAt ?? null,
        changedBy: e.changedBy ? String(e.changedBy) : null,
        actorRole: e.actorRole ?? null,
    }));
    // A legacy order that received its first stored event from a Phase 6
    // transition has no stored "pending" event; prepend the one derived
    // from its real createdAt so the timeline stays complete and honest.
    if (events.length && events[0].status !== 'pending' && order.createdAt) {
        events.unshift({
            status: 'pending',
            changedAt: order.createdAt,
            changedBy: order.customerId ? String(order.customerId) : null,
            actorRole: 'customer',
        });
    }
    return events.length ? events : deriveLegacyHistory(order);
}

function deriveLegacyHistory(order) {
    const events = [];
    if (order.createdAt) {
        events.push({ status: 'pending', changedAt: order.createdAt, changedBy: order.customerId ? String(order.customerId) : null, actorRole: 'customer' });
    }
    if ((order.status === 'accepted' || order.status === 'rejected') && order.decidedAt) {
        events.push({ status: order.status, changedAt: order.decidedAt, changedBy: order.vendorId ? String(order.vendorId) : null, actorRole: 'vendor' });
    }
    if (order.status === 'cancelled' && order.cancelledAt) {
        events.push({ status: 'cancelled', changedAt: order.cancelledAt, changedBy: order.customerId ? String(order.customerId) : null, actorRole: 'customer' });
    }
    return events;
}

async function listOrders(filter, query) {
    const { page, limit, skip } = parsePagination(query);
    const collection = getDb().collection('orders');
    const [total, docs] = await Promise.all([
        collection.countDocuments(filter),
        collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    ]);
    return {
        items: await serializeOrders(docs),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
}

function parseStatusFilter(value) {
    if (value === undefined) return undefined;
    if (!STATUSES.includes(value)) throw new OrderError(400, 'Invalid status filter.');
    return value;
}

// -- Customer ---------------------------------------------------------------

const customerOnly = [requireAuth, requireRole('customer')];

router.post('/orders', ...customerOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const { itemId, deliveryDate, deliveryAddress, message } = req.body ?? {};
        if (!itemId || !ObjectId.isValid(String(itemId))) {
            throw new OrderError(400, 'A valid menu item is required.');
        }
        const address = typeof deliveryAddress === 'string' ? deliveryAddress.trim() : '';
        if (!address || address.length > 500) {
            throw new OrderError(400, 'Delivery address is required (max 500 characters).');
        }
        const msg = message === undefined || message === null ? '' : String(message).trim();
        if (msg.length > 500) throw new OrderError(400, 'Message must be at most 500 characters.');

        const { key, date } = normalizeDeliveryDate(deliveryDate);

        const item = await getDb().collection('menuItems').findOne({ _id: toObjectId(itemId) });
        if (!item) throw new OrderError(404, 'Menu item not found.');
        if (String(item.vendorId) === String(req.auth.userId)) {
            throw new OrderError(403, 'You cannot order your own menu item.');
        }
        if (item.status !== 'approved' || item.isAvailable !== true) {
            throw new OrderError(409, 'This menu item is not currently available to order.');
        }

        const vendor = await findUserById(item.vendorId);
        const now = new Date();
        const activeDuplicateKey = `${req.auth.userId}:${item._id}:${key}`;
        const doc = {
            itemId: item._id,
            vendorId: item.vendorId,
            customerId: toObjectId(req.auth.userId),
            deliveryDate: date,
            deliveryDateKey: key,
            deliveryAddress: address,
            message: msg,
            status: 'pending',
            statusHistory: [
                { status: 'pending', changedAt: now, changedBy: toObjectId(req.auth.userId), actorRole: 'customer' },
            ],
            activeDuplicateKey,
            // Immutable snapshots keep order history readable even if the
            // menu item or vendor profile later changes/disappears.
            itemSnapshot: {
                itemName: item.itemName,
                category: item.category,
                price: item.price,
                location: item.location,
                images: item.images ?? [],
            },
            vendorSnapshot: safeUser(vendor),
            createdAt: now,
            updatedAt: now,
        };

        const existing = await getDb().collection('orders').findOne({
            activeDuplicateKey,
            status: { $in: ACTIVE_STATUSES },
        });
        if (existing) {
            throw new OrderError(409, 'You already have an active order for this item on the selected delivery date.');
        }

        let insertedId;
        try {
            ({ insertedId } = await getDb().collection('orders').insertOne(doc));
        } catch (err) {
            if (err.code === 11000) {
                throw new OrderError(409, 'You already have an active order for this item on the selected delivery date.');
            }
            throw err;
        }
        const created = await getDb().collection('orders').findOne({ _id: insertedId });
        const [serialized] = await serializeOrders([created]);
        res.status(201).json({ success: true, data: { order: serialized } });
    } catch (err) {
        next(err);
    }
});

router.get('/orders', ...customerOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const filter = { customerId: toObjectId(req.auth.userId) };
        const status = parseStatusFilter(req.query.status);
        if (status) filter.status = status;
        const data = await listOrders(filter, req.query);
        res.json({ success: true, data });
    } catch (err) {
        next(err);
    }
});

router.get('/orders/:id', ...customerOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const order = await getDb()
            .collection('orders')
            .findOne({ _id: toObjectId(req.params.id), customerId: toObjectId(req.auth.userId) });
        if (!order) throw new OrderError(404, 'Order not found.');
        const [serialized] = await serializeOrders([order]);
        res.json({ success: true, data: { order: serialized } });
    } catch (err) {
        next(err);
    }
});

router.patch('/orders/:id/cancel', ...customerOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const collection = getDb().collection('orders');
        const now = new Date();
        const result = await collection.updateOne(
            {
                _id: toObjectId(req.params.id),
                customerId: toObjectId(req.auth.userId),
                status: 'pending',
            },
            {
                $set: { status: 'cancelled', cancelledAt: now, updatedAt: now },
                $unset: { activeDuplicateKey: '' },
                $push: { statusHistory: { status: 'cancelled', changedAt: now, changedBy: toObjectId(req.auth.userId), actorRole: 'customer' } },
            }
        );
        if (result.matchedCount === 0) {
            const existing = await collection.findOne({
                _id: toObjectId(req.params.id),
                customerId: toObjectId(req.auth.userId),
            });
            if (!existing) throw new OrderError(404, 'Order not found.');
            throw new OrderError(409, `Only pending orders can be cancelled (current status: ${existing.status}).`);
        }
        const updated = await collection.findOne({ _id: toObjectId(req.params.id) });
        const [serialized] = await serializeOrders([updated]);
        res.json({ success: true, data: { order: serialized } });
    } catch (err) {
        next(err);
    }
});

router.get('/customer/dashboard/stats', ...customerOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const orders = getDb().collection('orders');
        const base = { customerId: toObjectId(req.auth.userId) };
        const [total, pending, accepted, rejected, cancelled] = await Promise.all([
            orders.countDocuments(base),
            orders.countDocuments({ ...base, status: 'pending' }),
            orders.countDocuments({ ...base, status: 'accepted' }),
            orders.countDocuments({ ...base, status: 'rejected' }),
            orders.countDocuments({ ...base, status: 'cancelled' }),
        ]);
        res.json({ success: true, data: { total, pending, accepted, rejected, cancelled } });
    } catch (err) {
        next(err);
    }
});

// -- Vendor -----------------------------------------------------------------

const vendorOnly = [requireAuth, requireRole('vendor')];

router.get('/vendor/orders', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const filter = { vendorId: toObjectId(req.auth.userId) };
        const status = parseStatusFilter(req.query.status);
        if (status) filter.status = status;
        if (req.query.search?.trim()) {
            const pattern = new RegExp(escapeRegExp(req.query.search.trim().slice(0, 100)), 'i');
            const matchingUsers = await getDb()
                .collection(userCollectionName())
                .find({ $or: [{ name: pattern }, { email: pattern }] }, { projection: { _id: 1 } })
                .toArray();
            filter.$or = [
                { 'itemSnapshot.itemName': pattern },
                { customerId: { $in: matchingUsers.map((u) => u._id) } },
            ];
        }
        const data = await listOrders(filter, req.query);
        res.json({ success: true, data });
    } catch (err) {
        next(err);
    }
});

router.get('/vendor/orders/:id', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const order = await getDb()
            .collection('orders')
            .findOne({ _id: toObjectId(req.params.id), vendorId: toObjectId(req.auth.userId) });
        if (!order) throw new OrderError(404, 'Order not found.');
        const [serialized] = await serializeOrders([order]);
        res.json({ success: true, data: { order: serialized } });
    } catch (err) {
        next(err);
    }
});

async function vendorDecision(req, res, next, targetStatus) {
    try {
        await connectToMongoDB()
        const collection = getDb().collection('orders');
        const now = new Date();
        const update = {
            $set: { status: targetStatus, decidedAt: now, updatedAt: now },
            $push: { statusHistory: { status: targetStatus, changedAt: now, changedBy: toObjectId(req.auth.userId), actorRole: 'vendor' } },
        };
        if (targetStatus === 'rejected') {
            // Releasing the duplicate key lets the customer reorder.
            update.$unset = { activeDuplicateKey: '' };
        }
        const result = await collection.updateOne(
            {
                _id: toObjectId(req.params.id),
                vendorId: toObjectId(req.auth.userId),
                status: 'pending',
            },
            update
        );
        if (result.matchedCount === 0) {
            const existing = await collection.findOne({
                _id: toObjectId(req.params.id),
                vendorId: toObjectId(req.auth.userId),
            });
            if (!existing) throw new OrderError(404, 'Order not found.');
            throw new OrderError(409, `This order has already been processed (current status: ${existing.status}).`);
        }
        const updated = await collection.findOne({ _id: toObjectId(req.params.id) });
        const [serialized] = await serializeOrders([updated]);
        res.json({ success: true, data: { order: serialized } });
    } catch (err) {
        next(err);
    }
}

router.patch('/vendor/orders/:id/accept', ...vendorOnly, (req, res, next) =>
    vendorDecision(req, res, next, 'accepted')
);
router.patch('/vendor/orders/:id/reject', ...vendorOnly, (req, res, next) =>
    vendorDecision(req, res, next, 'rejected')
);

router.get('/vendor/dashboard/stats', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const vendorId = toObjectId(req.auth.userId);
        const items = getDb().collection('menuItems');
        const orders = getDb().collection('orders');
        const [totalMenuItems, activeMenuItems, menuPending, menuApproved, menuRejected, menuInactive, totalOrders, pendingOrders, acceptedOrders, rejectedOrders, cancelledOrders] =
            await Promise.all([
                items.countDocuments({ vendorId }),
                items.countDocuments({ vendorId, status: 'approved', isAvailable: true }),
                items.countDocuments({ vendorId, status: 'pending' }),
                items.countDocuments({ vendorId, status: 'approved' }),
                items.countDocuments({ vendorId, status: 'rejected' }),
                items.countDocuments({ vendorId, status: 'inactive' }),
                orders.countDocuments({ vendorId }),
                orders.countDocuments({ vendorId, status: 'pending' }),
                orders.countDocuments({ vendorId, status: 'accepted' }),
                orders.countDocuments({ vendorId, status: 'rejected' }),
                orders.countDocuments({ vendorId, status: 'cancelled' }),
            ]);
        res.json({
            success: true,
            data: {
                totalMenuItems,
                activeMenuItems,
                menuByStatus: { pending: menuPending, approved: menuApproved, rejected: menuRejected, inactive: menuInactive },
                pendingOrders,
                acceptedOrders,
                rejectedOrders,
                cancelledOrders,
                totalOrders,
                subscriptionPlan: req.auth.user.subscriptionPlan,
                subscriptionExpiresAt: req.auth.user.subscriptionExpiresAt,
                isPremium:
                    req.auth.user.subscriptionPlan === 'premium' &&
                    (!req.auth.user.subscriptionExpiresAt ||
                        new Date(req.auth.user.subscriptionExpiresAt).getTime() > Date.now()),
            },
        });
    } catch (err) {
        next(err);
    }
});

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
router.use((err, req, res, next) => {
    if (err instanceof OrderError) {
        return res.status(err.status).json({ success: false, error: err.message });
    }
    console.error('Order API error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

export default router;
