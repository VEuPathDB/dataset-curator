import { renderPresenter as renderGenomePresenter } from '../../shared/scripts/dataset-types/genome-assembly.js';

export * from '../../shared/scripts/dataset-types/genome-assembly.js';

const NAMES = ['A_RSRC', 'B_RSRC'];

export const renderPresenter = undefined;
export const presenterNames = () => NAMES;
export function renderPresenters(dir, opts) {
  const xml = renderGenomePresenter(dir, opts);
  return NAMES.map((n) => xml.replace(/name="[^"]*"/, `name="${n}"`));
}
