import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses defaults when env is empty', () => {
    expect(loadConfig({})).toEqual({
      port: 3000,
      databaseUrl: 'postgres://csvapp:csvapp@localhost:5432/csvapp',
    });
  });

  it('reads PORT and DATABASE_URL', () => {
    expect(loadConfig({ PORT: '4000', DATABASE_URL: 'postgres://x/y' })).toEqual({
      port: 4000,
      databaseUrl: 'postgres://x/y',
    });
  });

  it.each(['abc', '0', '-1', '70000', '1.5'])('rejects PORT=%s', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(/Invalid PORT/);
  });
});
