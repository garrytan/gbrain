import type postgres from '#postgres';

type Parts = { host?: unknown; port?: unknown; path?: unknown; database?: unknown };

const remembered = new WeakMap<object, Parts>();

/**
 * Remember the host, port and database that `config.database_url` leaves out, as `pool` resolved them. The driver fills
 * them from PGHOST, PGPORT and PGDATABASE whenever a pool opens, so a reconnect could land in another database.
 */
export function rememberAddress<T extends { database_url?: string }>(config: T, pool: ReturnType<typeof postgres>): T {
  const url = config.database_url;
  const options = pool.options as Parts | undefined;
  if (!url || !options) return config;
  const authority = /:\/\/([^/?#]*)/.exec(url)?.[1] ?? '';
  const hosts = authority.slice(authority.lastIndexOf('@') + 1);
  const written = new URL(url.replace(hosts, hosts.split(',')[0]!));
  remembered.set(config, {
    ...(hosts ? {} : { host: options.host, path: options.path }),
    ...(written.port ? {} : { port: options.port }),
    ...(written.pathname.slice(1) ? {} : { database: options.database }),
  });
  return config;
}

/** Driver options that send a reconnect with `config` back to where it was connected before; empty on a first connect. */
export function rememberedAddress(config: object): Parts {
  return remembered.get(config) ?? {};
}
