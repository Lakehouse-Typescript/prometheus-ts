export function leadingZeros(value: bigint): number {
  if (value === 0n) {return 64;}
  let count = 0;
  for (let bit = 63n; bit >= 0n && ((value >> bit) & 1n) === 0n; bit -= 1n) {count += 1;}
  return count;
}

export function trailingZeros(value: bigint): number {
  if (value === 0n) {return 64;}
  let count = 0;
  while (((value >> BigInt(count)) & 1n) === 0n) {count += 1;}
  return count;
}
