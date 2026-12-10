import { useQuery } from '@tanstack/react-query';
import { ApiError, getHealth } from './api/client';

export function App() {
  const health = useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => getHealth(signal),
    retry: false,
  });

  let status: string;
  if (health.isPending) status = 'Checking server…';
  else if (health.isError) {
    // The server answers 503 when it is up but can't reach the database.
    const dbDown = health.error instanceof ApiError && health.error.status === 503;
    status = dbDown ? 'Server up, database down' : 'Server unreachable';
  } else status = 'Server and database up';

  return (
    <main className="app">
      <header>
        <h1>CSV Collaboration</h1>
        <p role="status" aria-live="polite">
          {status}
        </p>
      </header>
    </main>
  );
}
