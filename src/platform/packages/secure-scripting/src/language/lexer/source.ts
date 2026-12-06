import { ScriptFault } from '../../common/faults';
import { wireByteLength } from '../../wire/bytes';
import { ParseBudget } from '../parse-budget';
import { isHighSurrogate, isLowSurrogate } from './characters';

export let sourceText = (source: string | Uint8Array, budget: ParseBudget): string => {
  let length = typeof source === 'string' ? source.length : wireByteLength(source);
  if (length < 0 || length > budget.limits.sourceBytes) {
    throw new ScriptFault('syntax', 'Source byte limit exceeded');
  }

  if (typeof source !== 'string') {
    budget.charge(length);
    budget.allocate(length * 3);
    budget.sourceBytes = length;

    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
    } catch {
      throw new ScriptFault('syntax', 'Invalid UTF-8 source');
    }
  }

  budget.allocate(length * 2);
  for (let index = 0; index < length; index++) {
    budget.charge();
    let code = source.charCodeAt(index);

    if (isHighSurrogate(code)) {
      if (!isLowSurrogate(source.charCodeAt(index + 1))) {
        throw new ScriptFault('syntax', 'Invalid Unicode source', {
          start: index,
          end: index + 1
        });
      }

      index++;
      budget.sourceBytes += 4;
    } else {
      if (isLowSurrogate(code)) {
        throw new ScriptFault('syntax', 'Invalid Unicode source', {
          start: index,
          end: index + 1
        });
      }

      budget.sourceBytes += code < 128 ? 1 : code < 2048 ? 2 : 3;
    }

    if (budget.sourceBytes > budget.limits.sourceBytes) {
      throw new ScriptFault('syntax', 'Source byte limit exceeded');
    }
  }

  return source;
};
