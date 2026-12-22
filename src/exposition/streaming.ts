import type { Exemplar } from '../model/exemplar.js';
import type { Sample } from '../model/sample.js';

export type ExpositionStreamSink = Readonly<{
  sample: (sample: Sample, lineNumber: number) => void;
  exemplar: (exemplar: Exemplar, lineNumber: number) => void;
}>;
