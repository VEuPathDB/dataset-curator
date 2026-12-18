export * from '../../shared/scripts/dataset-types/genome-assembly.js';

const SOURCE = { type: 'server', paths: ['/staging/products.txt'] };

export const datasetClasses = ['productNames', 'comments'];
export const ownRecordFiles = ['samples.json'];
export function assertCuratedAgree() {}

export function deriveEntries(dir, entries = [], classDefs) {
  return {
    entries: entries.map(({ organism, ...e }) => ({ ...e, props: e.props ?? {}, source: SOURCE })),
    ownRecords: { [process.env.DERIVE_ENTRIES_RECORD ?? 'samples.json']: { classes: Object.keys(classDefs).sort() } }
  };
}
