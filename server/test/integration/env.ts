/** Defaults to the compose database's local port, in its own test database. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://csvapp:csvapp@localhost:5433/csvapp_test';
