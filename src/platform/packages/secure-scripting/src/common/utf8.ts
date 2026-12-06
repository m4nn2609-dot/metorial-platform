export let utf8Size = (value: string): number => {
  let bytes = 0;

  for (let i = 0; i < value.length; i++) {
    let code = value.charCodeAt(i);

    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code < 0xd800 || code > 0xdfff) bytes += 3;
    else if (code < 0xdc00 && i + 1 < value.length) {
      let low = value.charCodeAt(++i);
      if (low < 0xdc00 || low > 0xdfff) return -1;
      bytes += 4;
    } else return -1;
  }

  return bytes;
};
