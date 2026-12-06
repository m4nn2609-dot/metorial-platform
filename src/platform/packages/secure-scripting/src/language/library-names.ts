let staticCalls = new Set([
  'Object.keys',
  'Object.values',
  'Object.entries',
  'Object.fromEntries',
  'Object.hasOwn',
  'Math.abs',
  'Math.min',
  'Math.max',
  'Math.round',
  'Math.floor',
  'Math.ceil',
  'Math.trunc',
  'Math.sqrt',
  'Math.pow',
  'Math.sign',
  'Number.isFinite',
  'Number.isInteger',
  'Number.isSafeInteger',
  'Number.parseInt',
  'Number.parseFloat',
  'String',
  'Number',
  'Boolean',
  'JSON.parse',
  'JSON.stringify',
  'atob',
  'btoa',
  'Encoding.utf8Encode',
  'Encoding.utf8Decode',
  'Encoding.base64Encode',
  'Encoding.base64Decode',
  'Encoding.hexEncode',
  'Encoding.hexDecode',
  'Encoding.urlEncode',
  'Encoding.urlDecode'
]);
let staticProperties = new Map([
  ['Math.PI', Math.PI],
  ['Math.E', Math.E]
]);
let constructors = new Set(['Date', 'Map', 'Set']);
let roots = new Set([
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ExternalError',
  'Object',
  'Math',
  'Number',
  'String',
  'Boolean',
  'JSON',
  'atob',
  'btoa',
  'Encoding',
  ...constructors
]);

export let isLibraryCall = (name: string): boolean => staticCalls.has(name);

export let isLibraryProperty = (name: string): boolean => staticProperties.has(name);

export let libraryProperty = (name: string): number | undefined => staticProperties.get(name);

export let isLibraryConstructor = (name: string): boolean => constructors.has(name);

export let isLibraryRoot = (name: string): boolean => roots.has(name);
