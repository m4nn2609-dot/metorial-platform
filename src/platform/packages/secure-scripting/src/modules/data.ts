import { ScriptFault } from '../common/faults';
import type { Limits } from '../common/limits';
import type { Checkpoint } from '../common/types';
import type { ValueMeter } from '../runtime/values/meter';
import { Values } from '../runtime/values/values';
import type { DataFile } from './bundle/files';

export type DataMetrics = {
  codeFiles?: number;
  codeBytes?: number;
  jsonFiles?: number;
  jsonBytes?: number;
  textFiles?: number;
  textBytes?: number;
  dataModulesPrepared?: number;
  dataPreparationBytes?: number;
  jsonPreparationWork?: number;
  jsonItems?: number;
  resolutionAttempts?: number;
};

export let dataPreparation = (
  limits: Limits,
  checkpoint: Checkpoint,
  charge: (work: number, memory?: number) => void,
  metrics: DataMetrics
) => {
  let jsonItems = 0;
  let allocate = (bytes: number) => {
    charge(0, bytes);
    metrics.dataPreparationBytes = (metrics.dataPreparationBytes ?? 0) + bytes;
  };
  let textValues = new Values<ValueMeter>({
    limits,
    checkpoint,
    allocate,
    charge: (units = 1) => charge(units)
  });
  let jsonValues = new Values<ValueMeter>({
    limits,
    checkpoint,
    allocate,
    charge: (units = 1) => {
      charge(units);
      metrics.jsonPreparationWork = (metrics.jsonPreparationWork ?? 0) + units;
    }
  });

  return (file: DataFile) => {
    allocate(96);
    let value =
      file.format === 'text'
        ? textValues.string(file.text)
        : jsonValues.parseJson(file.text, file.bytes, () => {
            if (jsonItems === limits.wireItems)
              throw new ScriptFault('memory', 'Aggregate JSON item limit exceeded');
            metrics.jsonItems = ++jsonItems;
          });

    metrics.dataModulesPrepared = (metrics.dataModulesPrepared ?? 0) + 1;
    return value;
  };
};
