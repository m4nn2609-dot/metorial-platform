import type { ArrayValue, Composite, ObjectValue, Value } from './value';

export let isComposite = (value: Value): value is Composite =>
  value !== null &&
  typeof value === 'object' &&
  (value.kind === 'array' ||
    value.kind === 'object' ||
    value.kind === 'instance' ||
    value.kind === 'map');

export let visitChildren = (value: Composite, visit: (child: Value) => void): void => {
  switch (value.kind) {
    case 'array':
      for (let child of value.items) visit(child);
      return;
    case 'object':
      for (let child of value.entries.values()) visit(child);
      return;
    case 'instance':
      for (let child of value.fields.values()) visit(child);
      return;
    case 'map':
      for (let entry of value.entries) visit(entry[1]);
  }
};

export let isArray = (value: Value): value is ArrayValue =>
  isComposite(value) && value.kind === 'array';

export let isObject = (value: Value): value is ObjectValue =>
  isComposite(value) && value.kind === 'object';
