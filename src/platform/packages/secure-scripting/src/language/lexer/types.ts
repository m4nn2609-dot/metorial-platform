import type { Span } from '../../common/types';

export type Token = {
  kind:
    | 'word'
    | 'number'
    | 'string'
    | 'symbol'
    | 'eof'
    | 'regex'
    | 'templateStart'
    | 'templateMiddle'
    | 'templateEnd'
    | 'templatePlain';
  flags?: string;
  text: string;
  span: Span;
};
