export interface Config {
  port: number;
  databaseUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  return {
    port,
    databaseUrl:
      // Matches the compose db's local port, so `npm run dev` works next to
      // `docker compose up -d db`. Compose sets DATABASE_URL for the container.
      env.DATABASE_URL ?? 'postgres://csvapp:csvapp@localhost:5433/csvapp',
  };
}
