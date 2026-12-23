import { Router } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { connectToMongoDB, getDb, getMongoClient } from '../db.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { isPremiumActive } from '../lib/stripe.js';

// ---------------------------------------------------------------------------
// PizzaHub menu APIs (Phase 3)
// - Public: only status=approved AND isAvailable=true items are visible.
// - Vendor: own items only; ownership from the JWT subject, never the body.
// - Admin: approval workflow; Free-plan limit enforced transactionally.
// Images are uploaded to ImgBB server-side (IMGBB_API_KEY never leaves here).
// ---------------------------------------------------------------------------

export const MENU_CATEGORIES = [
    'Classic Pizzas',
    'Vegetarian Pizzas',
    'Meat Lovers',
    'Specialty / Gourmet Pizzas',
    'Sides & Appetizers',
    'Beverages & Desserts',
];

const FREE_ACTIVE_LIMIT = 3;
const FEATURED_LIMIT = 8;
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

class MenuError extends Error {
    constructor(status, message, extra = {}) {
        super(message);
        this.status = status;
        // Structured fields (e.g. FREE_MENU_LIMIT_REACHED) surfaced by the
        // router error handler alongside the conventional message.
        Object.assign(this, extra);
    }
}

function freeMenuLimitError(currentCount, context) {
    const message = context === 'approval'
        ? 'This Vendor has reached the 3-item Free plan limit. The item cannot be activated unless the Vendor upgrades to Premium or an existing active item is removed/deactivated.'
        : 'You have reached your free menu limit of 3 items. Upgrade to Premium to add more menu items.';
    return new MenuError(409, message, {
        code: 'FREE_MENU_LIMIT_REACHED',
        limit: FREE_ACTIVE_LIMIT,
        currentCount,
        upgradeRequired: true,
    });
}

const router = Router();

export async function ensureMenuIndexes() {
    const items = getDb().collection('menuItems');
    await Promise.all([
        items.createIndex({ vendorId: 1, createdAt: -1 }),
        items.createIndex({ status: 1, isAvailable: 1, createdAt: -1 }),
        items.createIndex({ status: 1, isAvailable: 1, price: 1 }),
        items.createIndex({ status: 1, isAvailable: 1, category: 1 }),
    ]);
}

// -- helpers ---------------------------------------------------------------

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function toObjectId(value) {
    if (value instanceof ObjectId) return value;
    return ObjectId.isValid(String(value)) ? new ObjectId(String(value)) : value;
}

// Delegates to the single server-wide rule in lib/stripe.js.
function isPremiumEligible(vendor) {
    return isPremiumActive(vendor);
}

function serializeVendor(vendor) {
    if (!vendor) return null;
    return {
        id: String(vendor._id ?? vendor.id ?? ''),
        name: vendor.name ?? null,
        businessName: vendor.businessName ?? null,
        image: vendor.image ?? null,
        isPremium: isPremiumEligible(vendor),
    };
}

function serializeItem(item, vendor = null) {
    return {
        id: String(item._id),
        vendorId: String(item.vendorId),
        itemName: item.itemName,
        category: item.category,
        description: item.description,
        price: item.price,
        location: item.location,
        images: item.images ?? [],
        status: item.status,
        isAvailable: item.isAvailable === true,
        isFeatured: item.isFeatured === true,
        featuredAt: item.featuredAt ?? null,
        createdAt: item.createdAt ?? null,
        updatedAt: item.updatedAt ?? null,
        approvedAt: item.approvedAt ?? null,
        rejectedAt: item.rejectedAt ?? null,
        rejectionReason: item.rejectionReason ?? null,
        vendor: vendor ? serializeVendor(vendor) : null,
    };
}

async function getVendorMap(vendorIds) {
    const unique = [...new Set(vendorIds.map((id) => String(id)))];
    if (!unique.length) return new Map();
    const docs = await getDb()
        .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
        .find({ _id: { $in: unique.map(toObjectId) } })
        .toArray();
    return new Map(docs.map((d) => [String(d._id), d]));
}

async function attachVendors(items) {
    const map = await getVendorMap(items.map((i) => i.vendorId));
    return items.map((item) => serializeItem(item, map.get(String(item.vendorId)) ?? null));
}

function parsePagination(query) {
    const page = Number.parseInt(query.page ?? '1', 10);
    const limit = Number.parseInt(query.limit ?? '12', 10);
    if (!Number.isInteger(page) || page < 1) throw new MenuError(400, 'Invalid page parameter.');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new MenuError(400, 'Invalid limit parameter (1-50).');
    }
    return { page, limit, skip: (page - 1) * limit };
}

function parsePriceFilter(query) {
    let minPrice;
    let maxPrice;
    if (query.minPrice !== undefined) {
        minPrice = Number(query.minPrice);
        if (!Number.isFinite(minPrice) || minPrice < 0) throw new MenuError(400, 'Invalid minPrice.');
    }
    if (query.maxPrice !== undefined) {
        maxPrice = Number(query.maxPrice);
        if (!Number.isFinite(maxPrice) || maxPrice < 0) throw new MenuError(400, 'Invalid maxPrice.');
    }
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
        throw new MenuError(400, 'minPrice must not exceed maxPrice.');
    }
    return { minPrice, maxPrice };
}

function buildPublicFilter(query) {
    const filter = { status: 'approved', isAvailable: true };
    if (query.search?.trim()) {
        filter.itemName = { $regex: escapeRegExp(query.search.trim().slice(0, 100)), $options: 'i' };
    }
    if (query.category) {
        if (!MENU_CATEGORIES.includes(query.category)) throw new MenuError(400, 'Invalid category.');
        filter.category = query.category;
    }
    if (query.location?.trim()) {
        filter.location = { $regex: `^${escapeRegExp(query.location.trim().slice(0, 100))}$`, $options: 'i' };
    }
    const { minPrice, maxPrice } = parsePriceFilter(query);
    if (minPrice !== undefined || maxPrice !== undefined) {
        filter.price = {};
        if (minPrice !== undefined) filter.price.$gte = minPrice;
        if (maxPrice !== undefined) filter.price.$lte = maxPrice;
    }
    return filter;
}

function parseSort(query) {
    switch (query.sort ?? 'newest') {
        case 'price_asc':
            return { price: 1, createdAt: -1 };
        case 'price_desc':
            return { price: -1, createdAt: -1 };
        case 'newest':
            return { createdAt: -1 };
        default:
            throw new MenuError(400, 'Invalid sort parameter. Use price_asc, price_desc or newest.');
    }
}

function validateItemFields(input, { partial = false } = {}) {
    const out = {};
    const has = (k) => input[k] !== undefined;

    if (!partial || has('itemName')) {
        const v = typeof input.itemName === 'string' ? input.itemName.trim() : '';
        if (!v || v.length > 120) throw new MenuError(400, 'Item name is required (max 120 characters).');
        out.itemName = v;
    }
    if (!partial || has('category')) {
        if (!MENU_CATEGORIES.includes(input.category)) {
            throw new MenuError(400, `Category must be one of: ${MENU_CATEGORIES.join(', ')}.`);
        }
        out.category = input.category;
    }
    if (!partial || has('description')) {
        const v = typeof input.description === 'string' ? input.description.trim() : '';
        if (!v || v.length > 2000) throw new MenuError(400, 'Description is required (max 2000 characters).');
        out.description = v;
    }
    if (!partial || has('price')) {
        const v = Number(input.price);
        if (!Number.isFinite(v) || v <= 0 || v > 100000) throw new MenuError(400, 'Price must be a positive number.');
        out.price = Math.round(v * 100) / 100;
    }
    if (!partial || has('location')) {
        const v = typeof input.location === 'string' ? input.location.trim() : '';
        if (!v || v.length > 120) throw new MenuError(400, 'Location is required (max 120 characters).');
        out.location = v;
    }
    return out;
}

// Count active items for a vendor (optionally excluding one item).
async function countActive(vendorId, excludeId, session) {
    return getDb()
        .collection('menuItems')
        .countDocuments(
            {
                vendorId: toObjectId(vendorId),
                status: 'approved',
                isAvailable: true,
                ...(excludeId ? { _id: { $ne: toObjectId(excludeId) } } : {}),
            },
            session ? { session } : {}
        );
}

// Transactionally verify the Free limit, then run `apply(session)`.
// Prevents two simultaneous approvals/activations from both slipping past
// the limit. Premium-eligible vendors (from MongoDB) are exempt.
async function activateWithinLimit(vendorId, excludeItemId, apply) {
    const session = getMongoClient().startSession();
    try {
        await session.withTransaction(async () => {
            const vendorCollection = getDb().collection(
                process.env.AUTH_USER_COLLECTION?.trim() || 'user'
            );
            const vendor = await vendorCollection.findOne(
                { _id: toObjectId(vendorId) },
                { session }
            );
            if (!vendor) throw new MenuError(404, 'Vendor not found.');

            // Serialize concurrent activations on this vendor: touching the
            // vendor document makes a simultaneous transaction hit a write
            // conflict, abort, and retry with a fresh snapshot that then
            // re-counts active items. (Predicate reads alone — e.g.
            // countDocuments over different menu documents — do not
            // conflict in MongoDB snapshot isolation.) Verified by test.
            await vendorCollection.updateOne(
                { _id: vendor._id },
                { $set: { updatedAt: new Date() } },
                { session }
            );

            if (!isPremiumEligible(vendor)) {
                const active = await countActive(vendorId, excludeItemId, session);
                if (active >= FREE_ACTIVE_LIMIT) {
                    throw freeMenuLimitError(active, 'approval');
                }
            }
            await apply(session);
        });
    } finally {
        await session.endSession();
    }
}

async function findOwnItem(req, res) {
    const item = await getDb()
        .collection('menuItems')
        .findOne({ _id: toObjectId(req.params.id) });
    if (!item || String(item.vendorId) !== String(req.auth.userId)) {
        res.status(404).json({ success: false, error: 'Menu item not found.' });
        return null;
    }
    return item;
}

// -- ImgBB upload ----------------------------------------------------------

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_IMAGES },
    fileFilter: (req, file, cb) => {
        if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
            cb(new MenuError(400, 'Only JPEG, PNG and WebP images are allowed.'));
        } else {
            cb(null, true);
        }
    },
});

function sniffImageType(buffer) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (
        buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) return 'image/webp';
    return null;
}

export function validateFiles(files) {
    if (!files?.length) throw new MenuError(400, 'At least one menu image is required.');
    if (files.length > MAX_IMAGES) throw new MenuError(400, `Maximum ${MAX_IMAGES} images per menu item.`);
    for (const file of files) {
        const sniffed = sniffImageType(file.buffer);
        if (!sniffed || sniffed !== file.mimetype) {
            throw new MenuError(400, 'Uploaded file content does not match an allowed image type (JPEG/PNG/WebP).');
        }
    }
}

export async function uploadToImgBB(files) {
    const apiKey = process.env.IMGBB_API_KEY?.trim();
    if (!apiKey) throw new MenuError(500, 'Image upload is not configured.');
    const urls = [];
    for (const file of files) {
        const form = new FormData();
        form.append('image', new Blob([file.buffer], { type: file.mimetype }), file.originalname || 'menu-image');
        const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
            method: 'POST',
            body: form,
        });
        const payload = await res.json().catch(() => null);
        const url = payload?.data?.url || payload?.data?.display_url;
        if (!res.ok || !url) {
            throw new MenuError(502, 'Image upload failed. Please try again.');
        }
        urls.push(url);
    }
    return urls;
}

// -- Public routes ---------------------------------------------------------

router.get('/menu/featured', async (req, res, next) => {
    try {
        await connectToMongoDB()
        const limitRaw = Number.parseInt(req.query.limit ?? '8', 10);
        if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 50) {
            throw new MenuError(400, 'Invalid limit parameter (1-50).');
        }
        const userCollection = process.env.AUTH_USER_COLLECTION?.trim() || 'user';
        const items = await getDb()
            .collection('menuItems')
            .aggregate([
                { $match: { status: 'approved', isAvailable: true, isFeatured: true } },
                {
                    $lookup: {
                        from: userCollection,
                        localField: 'vendorId',
                        foreignField: '_id',
                        as: 'vendorDoc',
                    },
                },
                { $unwind: { path: '$vendorDoc', preserveNullAndEmptyArrays: true } },
                {
                    $addFields: {
                        isPremiumVendor: {
                            $and: [
                                { $eq: ['$vendorDoc.subscriptionPlan', 'premium'] },
                                {
                                    $gt: ['$vendorDoc.subscriptionExpiresAt', '$$NOW'],
                                },
                            ],
                        },
                    },
                },
                { $sort: { isPremiumVendor: -1, featuredAt: -1, createdAt: -1 } },
                { $limit: Math.min(limitRaw, FEATURED_LIMIT) },
            ])
            .toArray();
        const data = items.map((item) => {
            const serialized = serializeItem(item, item.vendorDoc);
            if (serialized.vendor) serialized.vendor.isPremium = item.isPremiumVendor === true;
            delete serialized.vendor?.subscriptionPlan;
            return serialized;
        });
        res.json({ success: true, data: { items: data } });
    } catch (err) {
        next(err);
    }
});

router.get('/menu', async (req, res, next) => {
    try {
        await connectToMongoDB()
        const filter = buildPublicFilter(req.query);
        const sort = parseSort(req.query);
        const { page, limit, skip } = parsePagination(req.query);
        const collection = getDb().collection('menuItems');
        const [total, docs] = await Promise.all([
            collection.countDocuments(filter),
            collection.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
        ]);
        res.json({
            success: true,
            data: {
                items: await attachVendors(docs),
                pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/menu/:id', requireAuth, async (req, res, next) => {
    try {
        await connectToMongoDB()
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(404).json({ success: false, error: 'Menu item not found.' });
        }
        const item = await getDb()
            .collection('menuItems')
            .findOne({ _id: toObjectId(req.params.id) });
        if (!item) {
            return res.status(404).json({ success: false, error: 'Menu item not found.' });
        }
        const isPubliclyVisible = item.status === 'approved' && item.isAvailable === true;
        const isOwner = String(item.vendorId) === String(req.auth.userId);
        const isAdmin = req.auth.user.role === 'admin';
        if (!isPubliclyVisible && !isOwner && !isAdmin) {
            // Do not leak pending/rejected/inactive items to other users.
            return res.status(404).json({ success: false, error: 'Menu item not found.' });
        }
        const [serialized] = await attachVendors([item]);
        return res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        return next(err);
    }
});

// -- Vendor routes ---------------------------------------------------------

const vendorOnly = [requireAuth, requireRole('vendor')];

// Pre-upload images WITHOUT creating a menu item. Used only by the Add
// Menu form when a Free vendor at the limit is about to leave for Stripe
// Checkout: the returned ImgBB URLs are kept in the form draft
// (sessionStorage) and submitted as `imageUrls` on return, so already-
// uploaded images are neither lost nor re-uploaded. Vendor-only; same
// file validation as menu creation.
router.post('/vendor/menu-items/images', ...vendorOnly, upload.array('images'), async (req, res, next) => {
    try {
        await connectToMongoDB()
        validateFiles(req.files);
        const urls = await uploadToImgBB(req.files);
        res.status(201).json({ success: true, data: { urls } });
    } catch (err) {
        next(err);
    }
});

// Previously uploaded ImgBB URLs submitted with a restored draft after
// Premium checkout. Only ImgBB-hosted https URLs are accepted (the host
// our own upload endpoint returns) — arbitrary external URLs are not.
function parseRestoredImageUrls(body) {
    const raw = body?.imageUrls;
    if (raw === undefined || raw === null || raw === '') return null;
    let parsed;
    try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
        throw new MenuError(400, 'Invalid restored image references.');
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_IMAGES) {
        throw new MenuError(400, `Restored images must be between 1 and ${MAX_IMAGES} URLs.`);
    }
    return parsed.map((value) => {
        let url;
        try { url = new URL(String(value)); } catch { throw new MenuError(400, 'Invalid restored image URL.'); }
        if (url.protocol !== 'https:' || url.hostname !== 'i.ibb.co') {
            throw new MenuError(400, 'Restored images must be previously uploaded ImgBB images.');
        }
        return url.toString();
    });
}

router.post('/vendor/menu-items', ...vendorOnly, upload.array('images'), async (req, res, next) => {
    try {
        await connectToMongoDB()
        const fields = validateItemFields(req.body ?? {});
        // Free-limit gate at SUBMISSION time (before any ImgBB upload):
        // counts only active/approved+available items — pending drafts do
        // not consume slots. Concurrent submissions cannot bypass the
        // active limit because activation (admin approval / reactivation)
        // remains the transactional gate in activateWithinLimit.
        const vendorDoc = await getDb()
            .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
            .findOne({ _id: toObjectId(req.auth.userId) });
        if (!vendorDoc) throw new MenuError(404, 'Vendor account not found.');
        if (!isPremiumEligible(vendorDoc)) {
            const activeCount = await countActive(req.auth.userId, null, null);
            if (activeCount >= FREE_ACTIVE_LIMIT) {
                throw freeMenuLimitError(activeCount, 'creation');
            }
        }
        const restoredUrls = parseRestoredImageUrls(req.body ?? {});
        let images;
        if (restoredUrls) {
            images = restoredUrls;
        } else {
            validateFiles(req.files);
            images = await uploadToImgBB(req.files);
        }
        const now = new Date();
        const doc = {
            vendorId: toObjectId(req.auth.userId),
            ...fields,
            images,
            status: 'pending',
            isAvailable: true,
            isFeatured: false,
            featuredAt: null,
            createdAt: now,
            updatedAt: now,
        };
        const { insertedId } = await getDb().collection('menuItems').insertOne(doc);
        const created = await getDb().collection('menuItems').findOne({ _id: insertedId });
        const [serialized] = await attachVendors([created]);
        res.status(201).json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.get('/vendor/menu-items', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const { page, limit, skip } = parsePagination({ ...req.query, limit: req.query.limit ?? '50' });
        const filter = { vendorId: toObjectId(req.auth.userId) };
        if (req.query.status) {
            if (!['pending', 'approved', 'rejected', 'inactive'].includes(req.query.status)) {
                throw new MenuError(400, 'Invalid status filter.');
            }
            filter.status = req.query.status;
        }
        if (req.query.search?.trim()) {
            filter.itemName = { $regex: escapeRegExp(req.query.search.trim().slice(0, 100)), $options: 'i' };
        }
        const collection = getDb().collection('menuItems');
        const [total, docs] = await Promise.all([
            collection.countDocuments(filter),
            collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
        ]);
        res.json({
            success: true,
            data: {
                items: await attachVendors(docs),
                pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/vendor/menu-items/:id', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const item = await findOwnItem(req, res);
        if (!item) return;
        const [serialized] = await attachVendors([item]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.put('/vendor/menu-items/:id', ...vendorOnly, upload.array('images'), async (req, res, next) => {
    try {
        await connectToMongoDB()
        const item = await findOwnItem(req, res);
        if (!item) return;

        const fields = validateItemFields(req.body ?? {}, { partial: true });
        let newImages = null;
        if (req.files?.length) {
            validateFiles(req.files);
            newImages = await uploadToImgBB(req.files);
        }

        const materialKeys = ['itemName', 'category', 'description', 'price', 'location'];
        const materialChanged =
            materialKeys.some((k) => fields[k] !== undefined && fields[k] !== item[k]) || newImages !== null;

        const update = { ...fields, updatedAt: new Date() };
        if (newImages) update.images = newImages;
        if (materialChanged && (item.status === 'approved' || item.status === 'rejected')) {
            update.status = 'pending';
            update.approvedAt = null;
            update.approvedBy = null;
            update.rejectedAt = null;
            update.rejectedBy = null;
            update.rejectionReason = null;
        }

        await getDb()
            .collection('menuItems')
            .updateOne({ _id: item._id }, { $set: update });
        const updated = await getDb().collection('menuItems').findOne({ _id: item._id });
        const [serialized] = await attachVendors([updated]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.patch('/vendor/menu-items/:id/availability', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const item = await findOwnItem(req, res);
        if (!item) return;
        if (typeof req.body?.isAvailable !== 'boolean') {
            throw new MenuError(400, 'isAvailable must be a boolean.');
        }
        if (item.status !== 'approved') {
            throw new MenuError(409, 'Only approved items can have their availability changed. Pending, rejected or admin-inactivated items cannot be made public here.');
        }
        const apply = async (session) => {
            await getDb()
                .collection('menuItems')
                .updateOne(
                    { _id: item._id },
                    { $set: { isAvailable: req.body.isAvailable, updatedAt: new Date() } },
                    { session }
                );
        };
        if (req.body.isAvailable && item.isAvailable !== true) {
            await activateWithinLimit(item.vendorId, item._id, apply);
        } else {
            await apply(undefined);
        }
        const updated = await getDb().collection('menuItems').findOne({ _id: item._id });
        const [serialized] = await attachVendors([updated]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.delete('/vendor/menu-items/:id', ...vendorOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const item = await findOwnItem(req, res);
        if (!item) return;
        await getDb().collection('menuItems').deleteOne({ _id: item._id });
        res.json({ success: true, data: { deleted: true } });
    } catch (err) {
        next(err);
    }
});

// -- Admin routes ----------------------------------------------------------

const adminOnly = [requireAuth, requireRole('admin')];

router.get('/admin/menu-items', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const { page, limit, skip } = parsePagination(req.query);
        const filter = {};
        if (req.query.status) {
            if (!['pending', 'approved', 'rejected', 'inactive'].includes(req.query.status)) {
                throw new MenuError(400, 'Invalid status filter.');
            }
            filter.status = req.query.status;
        }
        if (req.query.category) {
            if (!MENU_CATEGORIES.includes(req.query.category)) throw new MenuError(400, 'Invalid category.');
            filter.category = req.query.category;
        }
        if (req.query.location?.trim()) {
            filter.location = { $regex: `^${escapeRegExp(req.query.location.trim().slice(0, 100))}$`, $options: 'i' };
        }
        if (req.query.search?.trim()) {
            filter.itemName = { $regex: escapeRegExp(req.query.search.trim().slice(0, 100)), $options: 'i' };
        }
        if (req.query.vendorId) {
            if (!ObjectId.isValid(req.query.vendorId)) throw new MenuError(400, 'Invalid vendorId.');
            filter.vendorId = toObjectId(req.query.vendorId);
        }
        const collection = getDb().collection('menuItems');
        const [total, docs, featuredCount] = await Promise.all([
            collection.countDocuments(filter),
            collection.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
            countFeatured(),
        ]);
        res.json({
            success: true,
            data: {
                items: await attachVendors(docs),
                featuredCount,
                featuredLimit: FEATURED_LIMIT,
                pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
            },
        });
    } catch (err) {
        next(err);
    }
});

router.get('/admin/menu-items/:id', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const item = await getDb()
            .collection('menuItems')
            .findOne({ _id: toObjectId(req.params.id) });
        if (!item) throw new MenuError(404, 'Menu item not found.');
        const [serialized] = await attachVendors([item]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.post('/admin/menu-items/:id/approve', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const collection = getDb().collection('menuItems');
        const item = await collection.findOne({ _id: toObjectId(req.params.id) });
        if (!item) throw new MenuError(404, 'Menu item not found.');
        if (item.status !== 'pending') {
            throw new MenuError(409, `Only pending items can be approved (current status: ${item.status}).`);
        }
        const now = new Date();
        await activateWithinLimit(item.vendorId, item._id, async (session) => {
            const result = await collection.updateOne(
                { _id: item._id, status: 'pending' },
                { $set: { status: 'approved', approvedAt: now, approvedBy: req.auth.userId, rejectedAt: null, rejectedBy: null, rejectionReason: null, updatedAt: now } },
                { session }
            );
            if (result.matchedCount === 0) {
                throw new MenuError(409, 'Item is no longer pending and cannot be approved.');
            }
        });
        const updated = await collection.findOne({ _id: item._id });
        const [serialized] = await attachVendors([updated]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

// Currently featured = flagged AND publicly visible (approved+available),
// the same definition the public /menu/featured endpoint uses.
async function countFeatured(session) {
    return getDb()
        .collection('menuItems')
        .countDocuments(
            { isFeatured: true, status: 'approved', isAvailable: true },
            session ? { session } : {}
        );
}

// Admin creation ON BEHALF of a vendor. Deliberately NOT subject to the
// vendor Free-plan 3-item limit: that restriction applies only when a
// vendor adds items under their own account (see POST /vendor/menu-items).
// The target vendor is taken from the validated body and looked up in
// MongoDB (must exist with role "vendor"); the admin's own plan/counts
// are never consulted. Items are created already approved, since the
// creating admin is the approving authority.
router.post('/admin/menu-items', ...adminOnly, upload.array('images'), async (req, res, next) => {
    try {
        await connectToMongoDB();
        const targetVendorId = req.body?.vendorId;
        if (!targetVendorId || !ObjectId.isValid(String(targetVendorId))) {
            throw new MenuError(400, 'A valid vendorId is required.');
        }
        const fields = validateItemFields(req.body ?? {});
        const vendorDoc = await getDb()
            .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
            .findOne({ _id: toObjectId(targetVendorId) });
        if (!vendorDoc || vendorDoc.role !== 'vendor') {
            throw new MenuError(400, 'Target user is not a vendor account.');
        }
        const restoredUrls = parseRestoredImageUrls(req.body ?? {});
        let images;
        if (restoredUrls) {
            images = restoredUrls;
        } else {
            validateFiles(req.files);
            images = await uploadToImgBB(req.files);
        }
        const now = new Date();
        const doc = {
            vendorId: vendorDoc._id,
            ...fields,
            images,
            status: 'approved',
            isAvailable: true,
            isFeatured: false,
            featuredAt: null,
            approvedAt: now,
            approvedBy: req.auth.userId,
            createdAt: now,
            updatedAt: now,
        };
        const { insertedId } = await getDb().collection('menuItems').insertOne(doc);
        const created = await getDb().collection('menuItems').findOne({ _id: insertedId });
        const [serialized] = await attachVendors([created]);
        res.status(201).json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.post('/admin/menu-items/:id/feature', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB();
        const collection = getDb().collection('menuItems');
        const item = await collection.findOne({ _id: toObjectId(req.params.id) });
        if (!item) throw new MenuError(404, 'Menu item not found.');
        if (item.status !== 'approved') {
            throw new MenuError(409, 'Only approved items can be featured.');
        }
        const now = new Date();
        const session = getMongoClient().startSession();
        try {
            await session.withTransaction(async () => {
                // Serialize concurrent feature requests on one shared lock
                // document: simultaneous transactions touching it hit a
                // write conflict, abort, and retry with a fresh count —
                // so the cap of 8 cannot be exceeded by racing requests.
                await getDb()
                    .collection('featuredLocks')
                    .updateOne(
                        { _id: 'featured-cap' },
                        { $set: { updatedAt: new Date() } },
                        { upsert: true, session }
                    );
                const current = await collection.findOne(
                    { _id: item._id },
                    { session }
                );
                if (!current || current.status !== 'approved') {
                    throw new MenuError(409, 'Item is no longer approved and cannot be featured.');
                }
                if (current.isFeatured === true) return; // idempotent
                const count = await countFeatured(session);
                if (count >= FEATURED_LIMIT) {
                    throw new MenuError(
                        409,
                        `Featured menu limit reached: ${count} of ${FEATURED_LIMIT} featured items are already selected. Remove a featured item first.`,
                        { code: 'FEATURED_MENU_LIMIT_REACHED', limit: FEATURED_LIMIT, currentCount: count }
                    );
                }
                const result = await collection.updateOne(
                    { _id: item._id, isFeatured: { $ne: true } },
                    { $set: { isFeatured: true, featuredAt: now, featuredBy: req.auth.userId, updatedAt: now } },
                    { session }
                );
                if (result.matchedCount === 0) {
                    throw new MenuError(409, 'Item was concurrently modified; please retry.');
                }
            });
        } finally {
            await session.endSession();
        }
        const [updated] = await attachVendors([await collection.findOne({ _id: item._id })]);
        const featuredCount = await countFeatured();
        res.json({ success: true, data: { item: updated, featuredCount, featuredLimit: FEATURED_LIMIT } });
    } catch (err) {
        next(err);
    }
});

router.post('/admin/menu-items/:id/unfeature', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB();
        const collection = getDb().collection('menuItems');
        const now = new Date();
        const result = await collection.updateOne(
            { _id: toObjectId(req.params.id) },
            { $set: { isFeatured: false, featuredAt: null, featuredBy: null, updatedAt: now } }
        );
        if (result.matchedCount === 0) throw new MenuError(404, 'Menu item not found.');
        const [updated] = await attachVendors([await collection.findOne({ _id: toObjectId(req.params.id) })]);
        const featuredCount = await countFeatured();
        res.json({ success: true, data: { item: updated, featuredCount, featuredLimit: FEATURED_LIMIT } });
    } catch (err) {
        next(err);
    }
});

router.post('/admin/menu-items/:id/reject', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
        const now = new Date();
        const result = await getDb()
            .collection('menuItems')
            .updateOne(
                { _id: toObjectId(req.params.id), status: 'pending' },
                { $set: { status: 'rejected', rejectedAt: now, rejectedBy: req.auth.userId, rejectionReason: reason || null, approvedAt: null, approvedBy: null, updatedAt: now } }
            );
        if (result.matchedCount === 0) {
            const exists = await getDb().collection('menuItems').findOne({ _id: toObjectId(req.params.id) });
            throw new MenuError(404, exists ? 'Only pending items can be rejected.' : 'Menu item not found.');
        }
        const updated = await getDb().collection('menuItems').findOne({ _id: toObjectId(req.params.id) });
        const [serialized] = await attachVendors([updated]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.patch('/admin/menu-items/:id/status', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const target = req.body?.status;
        if (!['inactive', 'approved'].includes(target)) {
            throw new MenuError(400, 'Admin status change supports only "inactive" or "approved" via this endpoint. Use approve/reject for pending items.');
        }
        const collection = getDb().collection('menuItems');
        const item = await collection.findOne({ _id: toObjectId(req.params.id) });
        if (!item) throw new MenuError(404, 'Menu item not found.');
        const now = new Date();

        if (target === 'inactive') {
            if (item.status !== 'approved') {
                throw new MenuError(409, 'Only approved items can be inactivated here.');
            }
            await collection.updateOne(
                { _id: item._id },
                { $set: { status: 'inactive', updatedAt: now } }
            );
        } else {
            // Reactivation inactive -> approved, subject to the Free limit.
            if (item.status !== 'inactive') {
                throw new MenuError(409, 'Only inactive items can be reactivated here. Pending items must use the approve endpoint.');
            }
            await activateWithinLimit(item.vendorId, item._id, async (session) => {
                const result = await collection.updateOne(
                    { _id: item._id, status: 'inactive' },
                    { $set: { status: 'approved', approvedAt: now, approvedBy: req.auth.userId, updatedAt: now } },
                    { session }
                );
                if (result.matchedCount === 0) throw new MenuError(409, 'Item status changed concurrently.');
            });
        }
        const updated = await collection.findOne({ _id: item._id });
        const [serialized] = await attachVendors([updated]);
        res.json({ success: true, data: { item: serialized } });
    } catch (err) {
        next(err);
    }
});

router.delete('/admin/menu-items/:id', ...adminOnly, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const result = await getDb()
            .collection('menuItems')
            .deleteOne({ _id: toObjectId(req.params.id) });
        if (result.deletedCount === 0) throw new MenuError(404, 'Menu item not found.');
        res.json({ success: true, data: { deleted: true } });
    } catch (err) {
        next(err);
    }
});

// -- router error handling ---------------------------------------------------

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
router.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        const message =
            err.code === 'LIMIT_FILE_SIZE'
                ? 'Image exceeds the 5 MB limit.'
                : err.code === 'LIMIT_FILE_COUNT'
                  ? `Maximum ${MAX_IMAGES} images per menu item.`
                  : 'Invalid file upload.';
        return res.status(status).json({ success: false, error: message });
    }
    if (err instanceof MenuError) {
        return res.status(err.status).json({
            success: false,
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.limit !== undefined ? { limit: err.limit } : {}),
            ...(err.currentCount !== undefined ? { currentCount: err.currentCount } : {}),
            ...(err.upgradeRequired !== undefined ? { upgradeRequired: err.upgradeRequired } : {}),
        });
    }
    console.error('Menu API error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

export default router;
