import type { NativePattern } from './native';
import type { CheckedPattern } from './pattern';

export type CompiledRegex = {
  checked: CheckedPattern;
  handle: NativePattern;
};

export type Match = {
  text: string;
  index: number;
  end: number;
  next: number;
  captures: readonly (string | null)[];
};

export type Input = {
  text: string;
  bytes: number;
  offsets: readonly number[];
};

export type RegexMetrics = Readonly<{
  regexCompiles: number;
  regexSearches: number;
  regexScannedBytes: number;
  regexMatches: number;
}>;

export class GuestRegex {
  readonly kind = 'regex';
}
