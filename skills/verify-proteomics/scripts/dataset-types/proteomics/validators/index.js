import { converted } from './converted.js';
import { quantShape } from './quant-shape.js';
import { peptideShape } from './peptide-shape.js';
import { analysisConfig } from './analysis-config.js';
import { referenceStrain } from './reference-strain.js';

/** converted first, so the report's preprocess sha256 comes from it. */
export const validators = [converted, quantShape, peptideShape, analysisConfig, referenceStrain];
