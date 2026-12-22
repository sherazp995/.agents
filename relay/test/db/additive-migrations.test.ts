import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const DIR = resolve(import.meta.dirname, '../../src/db/migrations')
/** What would break a daemon from before the migration, which keeps running its turns after a restart hands over. */
const BREAKS_OLDER = /\b(DROP\s+(TABLE|COLUMN)|RENAME\s+(TO|COLUMN)|ALTER\s+(COLUMN\s+)?\S+\s+(SET\s+DATA\s+)?TYPE|SET\s+NOT\s+NULL)\b/i

describe('migrations', () => {
  it('only add from 0037 on, so a retiring daemon still works against the new schema', () => {
    const later = readdirSync(DIR).filter((name) => name.endsWith('.sql') && name >= '0037')
    expect(later.filter((name) => BREAKS_OLDER.test(readFileSync(resolve(DIR, name), 'utf8').replace(/--.*$/gm, '')))).toEqual([])
    expect(BREAKS_OLDER.test('ALTER TABLE tasks DROP COLUMN phase')).toBe(true)
  })
})
