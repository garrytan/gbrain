import postgres from '#postgres';

/** Makes the database empty. Dropping its schema instead takes about 4,900 locks at once, and a server as it's installed has room for 6,400. */
export async function emptyDatabase(url: string): Promise<void> {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  const admin = postgres(Object.assign(new URL(url), { pathname: '/postgres' }).href, { max: 1, onnotice: () => {} });
  try {
    await admin`DROP DATABASE IF EXISTS ${admin(name)} WITH (FORCE)`;
    await admin`CREATE DATABASE ${admin(name)}`;
  } finally { await admin.end(); }
}
