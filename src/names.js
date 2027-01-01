// Account names are unique; upper and lower case are the same name.
import { sanitizeName } from './util.js';

// what the games call a player who has not typed a name: nobody may take these, or they would be taken from every guest
const RESERVED = ['player', 'king', 'strat', 'settler', 'shogun', 'samurai', 'yumi', 'guest', 'anonymous', 'computer', 'you', 'me', 'admin', 'server'];

export const nameKey = (name) => sanitizeName(name).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');

/** The name as it will be stored, or null if nobody can have it. */
export function accountName(raw) {
  const name = sanitizeName(raw);
  const key = nameKey(name);
  if ([...name].length < 2 || RESERVED.includes(key) || /^computer ?\d*$/.test(key) || /^player ?\d*$/.test(key)) return null;
  return name;
}
