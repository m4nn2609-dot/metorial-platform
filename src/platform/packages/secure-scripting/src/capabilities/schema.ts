import type { WireValue } from '../wire/options';

export type Schema =
  | 'json'
  | 'null'
  | 'boolean'
  | 'number'
  | 'string'
  | { type: 'array'; items: Schema }
  | { type: 'object'; fields: Readonly<Record<string, Schema>> };

export type DataCheck = (value: WireValue) => boolean;

export let compileSchema = (schema: Schema): DataCheck => {
  let nodes = 0;

  let compile = (part: Schema, depth: number): DataCheck => {
    if (++nodes > 256 || depth > 16) throw new RangeError('Capability schema limit exceeded');

    switch (part) {
      case 'json':
        return () => true;
      case 'null':
        return value => value === null;
      case 'string':
        return value => typeof value === 'string';
      case 'boolean':
        return value => typeof value === 'boolean';
      case 'number':
        return value => typeof value === 'number';
    }

    if (part?.type === 'array') {
      let checkItem = compile(part.items, depth + 1);

      return value => Array.isArray(value) && value.every(checkItem);
    }

    if (part?.type === 'object') {
      let fields = new Map<string, DataCheck>();

      for (let key of Object.keys(part.fields)) {
        let field = part.fields[key];
        if (key.length > 256 || field === undefined)
          throw new RangeError('Invalid capability schema field');

        fields.set(key, compile(field, depth + 1));
      }

      return value => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;

        let found = 0;
        for (let key of Object.keys(value)) {
          let check = fields.get(key);
          let field = value[key];
          if (!check || field === undefined || !check(field)) return false;

          found++;
        }

        return found === fields.size;
      };
    }

    throw new TypeError('Unknown capability schema');
  };

  return compile(schema, 0);
};
