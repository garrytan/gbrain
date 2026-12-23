/** Who is who on WhatsApp, kept in the queue's file: hidden IDs and the phone numbers behind them, and names. */
import type { MessageQueue } from '../queue.ts';
import type { Directory } from './read.ts';

export function makeDirectory(queue: MessageQueue, me: () => Directory['me'], numberOf: (lid: string) => Promise<string | null> = async () => null): Directory {
  queue.db.exec('CREATE TABLE IF NOT EXISTS names (id TEXT PRIMARY KEY, name TEXT NOT NULL, saved INTEGER NOT NULL)');
  const directory: Directory = {
    get me() { return me(); },
    same(lid, pn) { if (queue.resolve(lid) !== pn) queue.link(lid, pn); },
    async known(id) {
      const known = queue.resolve(id);
      if (known !== id || !id.endsWith('@lid')) return known;
      const pn = await numberOf(id);
      if (!pn) return id;
      const plain = `${pn.split(/[:@]/)[0]}@s.whatsapp.net`;
      directory.same(id, plain);
      return plain;
    },
    name: id => queue.db.query<{ name: string }, [string]>('SELECT name FROM names WHERE id=?').get(queue.resolve(id))?.name ?? null,
    rename(id, name, saved) {
      queue.db.query('INSERT INTO names(id,name,saved) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET name=?2, saved=?3 WHERE ?3>=saved').run(queue.resolve(id), name, saved ? 1 : 0);
    },
    sentAt: key => queue.sentAt(key),
  };
  return directory;
}
