import { MongoClient } from 'mongodb';

// Process-local MongoClient singleton for the persistent Express server.
// One client + one cached connection promise per process; route handlers
// must use getDb() and never create/connect/close their own client.

let client = null;
let connectionPromise = null;
let db = null;

function getDatabaseName() {
    return process.env.MONGODB_DATABASE?.trim() || 'pizza-hub-db';
}

function getMongoUri() {
    const uri = process.env.MONGODB_URI?.trim();
    if (!uri) {
        throw new Error(
            'MONGODB_URI is not set. Configure the full MongoDB connection URI in the server environment.'
        );
    }
    return uri;
}

export function getMongoClient() {
    if (!client) {
        client = new MongoClient(getMongoUri());
    }
    return client;
}

export async function connectToMongoDB() {
    if (db) {
        return client;
    }
    if (!connectionPromise) {
        const mongoClient = getMongoClient();
        connectionPromise = mongoClient
            .connect()
            .then((connectedClient) => {
                db = connectedClient.db(getDatabaseName());
                console.log('Connected to MongoDB');
                return connectedClient;
            })
            .catch(async (err) => {
                // Reset cached state so a later call can retry cleanly
                // instead of reusing a permanently rejected promise.
                connectionPromise = null;
                const failedClient = client;
                client = null;
                db = null;
                if (failedClient) {
                    await failedClient.close().catch(() => {});
                }
                throw err;
            });
    }
    return connectionPromise;
}

export function getDb() {
    if (!db) {
        throw new Error('Database not initialized. Call connectToMongoDB() before handling requests.');
    }
    return db;
}

export async function closeMongoClient() {
    if (connectionPromise) {
        await connectionPromise.catch(() => {});
    }
    connectionPromise = null;
    db = null;
    if (client) {
        const currentClient = client;
        client = null;
        await currentClient.close();
    }
}
