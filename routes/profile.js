import { Router } from 'express';
import multer from 'multer';
import { ObjectId } from 'mongodb';
import { connectToMongoDB, getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { uploadToImgBB, validateFiles } from './menu.js';

// Profile management (Phase 6). Permitted edits: name, businessName
// (vendors), image. Protected fields (role, subscription, blocked, email)
// are rejected outright if submitted — identity always comes from the
// verified JWT subject + MongoDB document.

const router = Router();
const PROTECTED_FIELDS = [
    'role', 'subscriptionPlan', 'subscriptionExpiresAt', 'isBlocked', 'email', 'emailVerified',
    'stripeCustomerId', 'stripeSubscriptionId', 'stripeSubscriptionStatus',
    'premiumCancelledAt', 'premiumExpiredAt', 'checkoutReservation', 'id', '_id',
];

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

function safeProfile(doc) {
    return {
        id: String(doc._id),
        name: doc.name ?? null,
        email: doc.email ?? null,
        image: doc.image ?? null,
        role: doc.role ?? null,
        isBlocked: doc.isBlocked === true,
        businessName: doc.businessName ?? null,
        subscriptionPlan: doc.subscriptionPlan ?? 'free',
        subscriptionExpiresAt: doc.subscriptionExpiresAt ?? null,
        createdAt: doc.createdAt ?? null,
    };
}

// Canonical routes are /profile*; /users/me/profile* are aliases so both
// the existing client and the Phase 6 suggested paths work.
router.get(['/profile', '/users/me/profile'], requireAuth, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const doc = await getDb()
            .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
            .findOne({ _id: new ObjectId(req.auth.userId) });
        if (!doc) return res.status(404).json({ success: false, error: 'User not found.' });
        return res.json({ success: true, data: { user: safeProfile(doc) } });
    } catch (err) {
        return next(err);
    }
});

router.patch(['/profile', '/users/me/profile'], requireAuth, async (req, res, next) => {
    try {
        await connectToMongoDB()
        const body = req.body ?? {};
        for (const field of PROTECTED_FIELDS) {
            if (field in body) {
                return res.status(400).json({ success: false, error: `The "${field}" field cannot be changed here.` });
            }
        }
        const update = {};
        if (body.name !== undefined) {
            const name = typeof body.name === 'string' ? body.name.trim() : '';
            if (!name || name.length > 120) {
                return res.status(400).json({ success: false, error: 'Name is required (max 120 characters).' });
            }
            update.name = name;
        }
        if (body.businessName !== undefined) {
            if (req.auth.user.role !== 'vendor') {
                return res.status(400).json({ success: false, error: 'Only vendor accounts can set a business name.' });
            }
            const businessName = body.businessName === null ? null : String(body.businessName).trim();
            if (businessName !== null && businessName.length > 120) {
                return res.status(400).json({ success: false, error: 'Business name must be at most 120 characters.' });
            }
            update.businessName = businessName || null;
        }
        if (body.image !== undefined) {
            if (body.image === null || body.image === '') {
                update.image = null;
            } else {
                let parsed;
                try { parsed = new URL(String(body.image)); } catch {
                    return res.status(400).json({ success: false, error: 'Profile image must be a valid URL.' });
                }
                if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                    return res.status(400).json({ success: false, error: 'Profile image must be an http(s) URL.' });
                }
                update.image = parsed.toString();
            }
        }
        if (Object.keys(update).length === 0) {
            return res.status(400).json({ success: false, error: 'No editable profile fields were provided.' });
        }
        update.updatedAt = new Date();
        await getDb()
            .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
            .updateOne({ _id: new ObjectId(req.auth.userId) }, { $set: update });
        const doc = await getDb()
            .collection(process.env.AUTH_USER_COLLECTION?.trim() || 'user')
            .findOne({ _id: new ObjectId(req.auth.userId) });
        return res.json({ success: true, data: { user: safeProfile(doc) } });
    } catch (err) {
        return next(err);
    }
});

router.post(['/profile/image', '/users/me/profile/image'], requireAuth, upload.single('image'), async (req, res, next) => {
    try {
        await connectToMongoDB()
        if (!req.file) {
            return res.status(400).json({ success: false, error: 'An image file is required.' });
        }
        validateFiles([req.file]);
        const [url] = await uploadToImgBB([req.file]);
        return res.json({ success: true, data: { url } });
    } catch (err) {
        return next(err);
    }
});

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
router.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({ success: false, error: err.code === 'LIMIT_FILE_SIZE' ? 'Image exceeds the 5 MB limit.' : 'Invalid file upload.' });
    }
    if (err.status && err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ success: false, error: err.message });
    }
    console.error('Profile API error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal server error' });
});

export default router;
