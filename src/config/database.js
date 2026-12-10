// Connections in this process's pool unless DATABASE_URL sets `connection_limit`. Well above what one pilot can hold
// (MAX_REQUESTS_IN_FLIGHT_PER_PILOT), and under PostgreSQL's default max_connections of 100 with room for a few replicas.
export const DEFAULT_POOL_SIZE = 20;

// How many requests one pilot may have in flight in this process before the next is answered 429.
export const MAX_REQUESTS_IN_FLIGHT_PER_PILOT = 8;

// Limits of an interactive transaction: `maxWait` for a pool connection, then `timeout` to finish, the wait for the
// pilot's lock included. This is the default for every transaction.
export const REQUEST_TRANSACTION = Object.freeze({ maxWait: 5_000, timeout: 10_000 });

// A settlement writes once per crew member under the lock, and timing one out only makes it be sent again.
export const SETTLEMENT_TRANSACTION = Object.freeze({ maxWait: 5_000, timeout: 20_000 });
