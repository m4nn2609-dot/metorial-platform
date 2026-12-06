export let isDigit = (code: number) => code >= 48 && code <= 57;

export let isWordStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95;

export let isWordPart = (code: number) => isWordStart(code) || isDigit(code);

export let isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

export let isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export let asciiWhitespace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 13;
