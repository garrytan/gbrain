/** gbrain's own skills plus gskills' book-mirror-synthesis, the follow-up skill whose text repeats "book mirror" more often than book-mirror's own. */
import { cpSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const BOOK_MIRROR_REQUESTS = ['Mirror this book', 'Make a book mirror for one of these books.'];

const SKILLS = join(import.meta.dir, '..', '..', 'skills');
const FOLLOW_UP = join(import.meta.dir, '..', 'fixtures', 'skill-resolver', 'book-mirror-synthesis');

export function seedBookMirrorSkills(dir: string): void {
  for (const name of readdirSync(SKILLS)) {
    const file = join(SKILLS, name, 'SKILL.md');
    if (existsSync(file)) cpSync(file, join(dir, name, 'SKILL.md'));
  }
  cpSync(FOLLOW_UP, join(dir, 'book-mirror-synthesis'), { recursive: true });
}
