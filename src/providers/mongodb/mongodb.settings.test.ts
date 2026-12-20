import { describe, expect, it } from 'vitest';
import { mongoDbSettings } from './mongodb.settings.js';

describe('MongoDB connection string auth source', () => {
  const base = { host: 'db', port: 27017, username: 'app', password: 'pw', database: 'shop' };

  it('authenticates against the saved auth source', () => {
    const url = mongoDbSettings.buildConnectionString({ ...base, authSource: 'shop' } as never);
    expect(url).toContain('authSource=shop');
    expect(url).not.toContain('authSource=admin');
  });

  it('keeps admin when no auth source is saved', () => {
    expect(mongoDbSettings.buildConnectionString(base as never)).toContain('authSource=admin');
  });

  it('adds no auth source without a username', () => {
    expect(mongoDbSettings.buildConnectionString({ host: 'db', authSource: 'shop' } as never)).not.toContain('authSource');
  });
});
