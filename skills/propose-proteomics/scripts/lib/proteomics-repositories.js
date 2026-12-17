/**
 * Study metadata from the proteomics repositories, for suggestions the curator confirms; never trusted as is.
 *
 * PRIDE Archive REST API v2, project by accession:
 *   https://www.ebi.ac.uk/pride/ws/archive/v2/projects/{PXD} (docs: https://www.ebi.ac.uk/pride/ws/archive/v2/swagger-ui.html)
 * MassIVE PROXI v0.1 dataset endpoint (schema: https://github.com/HUPO-PSI/proxi-schemas):
 *   https://massive.ucsd.edu/ProteoSAFe/proxi/v0.1/datasets/{MSV}
 */

export { repositoryInputName } from '../dataset-types/proteomics/curated.js';

const TIMEOUT_MS = 30_000;
const ACCESSION = /^(PXD|MSV)\d+$/;

const SOURCES = {
  PXD: {
    repository: 'PRIDE',
    api: (a) => `https://www.ebi.ac.uk/pride/ws/archive/v2/projects/${a}`,
    parse: (j, a) => ({
      title: j.title ?? '',
      description: j.projectDescription ?? '',
      species: names(j.organisms),
      instruments: names(j.instruments),
      pubmedIds: distinct((j.references ?? []).map((r) => r.pubmedID)),
      dois: distinct((j.references ?? []).map((r) => r.doi)),
      submitters: distinct([...(j.submitters ?? []), ...(j.labPIs ?? [])].map((p) => p.name)),
      url: `https://www.ebi.ac.uk/pride/archive/projects/${a}`
    })
  },
  MSV: {
    repository: 'MassIVE',
    api: (a) => `https://massive.ucsd.edu/ProteoSAFe/proxi/v0.1/datasets/${a}`,
    parse: (j, a) => ({
      title: j.title ?? '',
      description: j.summary ?? '',
      species: distinct((j.species ?? []).flat().filter((t) => t.accession === 'MS:1001469').map((t) => t.value)),
      instruments: names(j.instruments),
      pubmedIds: cvValues(j.publications, (t) => t.accession === 'MS:1000879'),
      dois: cvValues(j.publications, (t) => t.accession === 'MS:1001922' || /\bDOI\b/i.test(t.name)),
      submitters: cvValues(j.contacts, (t) => t.accession === 'MS:1000586'),
      url: (j.datasetLink ?? []).find((l) => l.accession === 'MS:1002488')?.value
        ?? `https://massive.ucsd.edu/ProteoSAFe/QueryMSV?id=${a}`
    })
  }
};

const distinct = (xs) => [...new Set(xs.filter((x) => x !== undefined && x !== null && String(x).trim() !== '').map((x) => String(x).trim()))];
const names = (cvs) => distinct((cvs ?? []).map((c) => c.name));
const cvValues = (groups, pick) => distinct((groups ?? []).flat().filter(pick).map((t) => t.value));

export function assertRepositoryAccession(accession) {
  if (!ACCESSION.test(accession)) throw new Error(`${JSON.stringify(accession)} is not a PRIDE PXD or MassIVE MSV accession (PXD/MSV followed by digits)`);
}

function sourceOf(accession) {
  assertRepositoryAccession(accession);
  return SOURCES[accession.slice(0, 3)];
}

export const repositoryUrl = (accession) => sourceOf(accession).api(accession);

export async function fetchRepositoryMetadata(accession, { fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const source = sourceOf(accession);
  const url = source.api(accession);
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${source.repository} ${url}: HTTP ${res.status}`);
  const body = await res.text();
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`${source.repository} ${url}: response is not JSON`);
  }
  return { repository: source.repository, ...source.parse(json, accession) };
}

/** The metadata, or { unavailable } naming why: repository metadata is optional to a proposal. */
export async function fetchRepositoryRecord(accession, options) {
  try {
    return await fetchRepositoryMetadata(accession, options);
  } catch (err) {
    return { unavailable: err.message };
  }
}
