import { DATASETS_DIR } from './project-organisms.js';
import { PROPOSALS_DIR } from './manifest.js';

export const ORTHOMCL_FILE = `${DATASETS_DIR}/OrthoMCL.xml`;
const PROP = /<prop +name="(orthomclAbbrev|abbrev|oldAbbrevsList)">([^<]*)<\/prop>/;
const RECORD_KEY = /"orthomclAbbrev"\s*:\s*"([^"]*)"/;
const RECORD_PATH = new RegExp(`^${PROPOSALS_DIR}/([^/]+)/curated/organism\\.json$`);

/**
 * Every orthomclAbbrev in use, as Map abbrev -> where: organism datasets of the project files, OrthoMCL.xml's abbrevs and
 * old abbrevs, and the organism records of proposals (all but exceptProposal). Lines are { path, text } as git grep gives them.
 */
export function takenOrthomclAbbrevs(lines, { exceptProposal } = {}) {
  const taken = new Map();
  const add = (abbrev, where) => { if (abbrev && !taken.has(abbrev)) taken.set(abbrev, where); };
  for (const { path, text } of lines) {
    const record = RECORD_PATH.exec(path);
    if (record) {
      if (record[1] !== exceptProposal) add(RECORD_KEY.exec(text)?.[1], `${PROPOSALS_DIR}/${record[1]}`);
      continue;
    }
    const [, name, value] = PROP.exec(text) ?? [];
    if (name === 'orthomclAbbrev') add(value.trim(), path);
    else if (name && path === ORTHOMCL_FILE) {
      const values = name === 'abbrev' ? [value] : value.split(',').map((v) => v.split(':').at(-1));
      for (const v of values) add(v.trim(), path);
    }
  }
  return taken;
}

/** takenOrthomclAbbrevs as ref has them. */
export const readTakenOrthomclAbbrevs = (git, ref, options) => takenOrthomclAbbrevs([
  ...git.grepOnRef(ref, '<prop +name="(orthomclAbbrev|abbrev|oldAbbrevsList)">', DATASETS_DIR),
  ...git.grepOnRef(ref, '"orthomclAbbrev"', `${PROPOSALS_DIR}/*/curated/organism.json`)
], options);

/**
 * The rule's orthomclAbbrev for organismFullName (genus initial and the epithet's first three letters) or, when taken,
 * the first free one varying the fourth letter through the epithet's later letters: { abbrev, rule, taken: [[abbrev, where]] }.
 * abbrev is null when the name has no lettered epithet of three or more letters or every candidate is taken.
 */
export function suggestOrthomclAbbrev(organismFullName, taken) {
  const [genus, epithet] = (organismFullName ?? '').trim().toLowerCase().split(/\s+/);
  if (!/^[a-z]/.test(genus ?? '') || !/^[a-z]{3,}$/.test(epithet ?? '')) {
    return { abbrev: null, rule: `"${organismFullName}" has no genus and lettered species epithet to abbreviate`, taken: [] };
  }
  const stem = genus[0] + epithet.slice(0, 2);
  const candidates = [...new Set([...epithet.slice(2)].map((letter) => stem + letter))];
  const clashes = [];
  for (const abbrev of candidates) {
    if (!taken.has(abbrev)) {
      const rule = abbrev === candidates[0] ? 'genus initial and first three letters of the species' : 'fourth letter varied through the species';
      return { abbrev, rule, taken: clashes };
    }
    clashes.push([abbrev, taken.get(abbrev)]);
  }
  return { abbrev: null, rule: 'every fourth-letter variant is taken', taken: clashes };
}

/** Why abbrev cannot be the orthomclAbbrev (undefined or taken), with a suggestion from organismFullName; null otherwise. */
export function orthomclAbbrevProblem(abbrev, organismFullName, taken) {
  if (abbrev !== undefined && !taken.has(abbrev)) return null;
  const why = abbrev ? `orthomclAbbrev ${abbrev} is already used in ${taken.get(abbrev)}` : 'orthomclAbbrev is never derived';
  const s = suggestOrthomclAbbrev(organismFullName, taken);
  const clashes = s.taken.map(([a, where]) => `${a} in ${where}`).join(', ');
  const detail = `${s.rule}${clashes ? `; taken: ${clashes}` : ''}`;
  const suggestion = s.abbrev ? `suggested: ${s.abbrev} (${detail})` : `no suggestion: ${detail}`;
  return `${why}; ${suggestion}; once the user agrees, pass --organism orthomclAbbrev=<4 to 8 lowercase letters>`;
}
