import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import { closeMongoClient, connectToMongoDB } from './db.js';
import { requireAuth } from './middleware/auth.js';
import menuRouter, { ensureMenuIndexes } from './routes/menu.js';
import orderRouter, { ensureOrderIndexes } from './routes/orders.js';
import subscriptionRouter, { ensureTransactionIndexes, stripeWebhookHandler } from './routes/subscriptions.js';
import adminRouter from './routes/admin.js';
import profileRouter from './routes/profile.js';

const app = express();
const port = process.env.PORT || 5000;

// Configurable CORS allowlist. Existing deployments may set CLIENT_URL;
// FRONTEND_URL is accepted as an equivalent alias. Comma-separated values
// are supported. Localhost defaults keep local development working without
// opening production to arbitrary origins. Authentication to Express uses
// Bearer JWTs (later phase), so cookies/credentials are not enabled.
const configuredOrigins = [process.env.CLIENT_URL, process.env.FRONTEND_URL]
    .filter(Boolean)
    .flatMap((value) =>
        value.split(',').map((origin) => origin.trim().replace(/\/+$/, '')).filter(Boolean)
    );
const allowedOrigins = new Set([
    ...configuredOrigins,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://pizza-hub-client-inky.vercel.app'
]);

app.use(
    cors({
        origin(origin, callback) {
            // Non-browser clients (curl, health checks) send no Origin.
            if (!origin || allowedOrigins.has(origin)) {
                callback(null, true);
            } else {
                callback(new Error('Not allowed by CORS'));
            }
        },
        credentials: false,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type'],
    })
);
// Stripe webhook FIRST, with the raw body it needs for signature
// verification — before the global JSON parser can consume/transform it.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), stripeWebhookHandler);

app.use(express.json());

app.get('/', (req, res) => {
    res.send('Hello World!');
});

// NOTE: The former anonymous GET /users dump was removed in Phase 1.
// User listing is an Admin-only feature and will be added only after
// JWT + role authorization exist (Phase 2+). No public replacement.

// Phase 2: minimal authenticated identity endpoint. Identity comes only
// from the verified JWT subject + MongoDB lookup (see middleware/auth.js);
// no user id is ever accepted from the request.
app.get('/auth/me', requireAuth, (req, res) => {
    res.json({ success: true, data: { user: req.auth.user } });
});

// Phase 3: menu APIs (public browse/featured, vendor CRUD, admin approval).
app.use(menuRouter);

// Phase 4: customer/vendor order APIs + dashboard order statistics.
app.use(orderRouter);

// Phase 5: vendor Premium subscription APIs + admin dashboard APIs.
app.use(subscriptionRouter);
app.use(adminRouter);
app.use(profileRouter);

// eslint-disable-next-line no-unused-vars -- Express error-handling signature
app.use((err, req, res, next) => {
    if (err.message === 'Not allowed by CORS') {
        return res.status(403).json({ error: 'Origin not allowed by CORS' });
    }
    console.error(err);
    return res.status(500).json({ error: 'Internal server error' });
});

let server = null;
let shuttingDown = false;

async function shutdown(signal) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);

    const forceExit = setTimeout(() => process.exit(1), 10000);
    forceExit.unref();

    try {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
        await closeMongoClient();
        clearTimeout(forceExit);
        process.exit(0);
    } catch (err) {
        console.error('Error during shutdown:', err.message);
        process.exit(1);
    }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function start() {
    try {
        // Connect before accepting traffic; never start with an
        // undefined/uninitialized database object.
        await connectToMongoDB();
        await ensureMenuIndexes();
        await ensureOrderIndexes();
        await ensureTransactionIndexes();
        server = app.listen(port, () => {
            console.log(`PizzaHub server listening on port ${port}`);
        });
    } catch (err) {
        console.error(`Failed to start PizzaHub server: ${err.message}`);
        process.exit(1);
    }
}

start();

export default app;
