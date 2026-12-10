function codePointAtUtf8(value: string, index: number): number {
  const first = value.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff) {
    const second = value.charCodeAt(index + 1);
    if (second >= 0xdc00 && second <= 0xdfff) {return value.codePointAt(index)!;}
    return 0xfffd;
  }
  return first >= 0xdc00 && first <= 0xdfff ? 0xfffd : first;
}

export function compareUtf8Strings(left: string, right: string): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftUnit = left.charCodeAt(index);
    const rightUnit = right.charCodeAt(index);
    if (leftUnit === rightUnit) {
      if (leftUnit < 0x80) {continue;}
    } else if (leftUnit < 0x80 && rightUnit < 0x80) {
      return leftUnit < rightUnit ? -1 : 1;
    }
    return compareUtf8StringsFrom(left, right, index);
  }
  if (left.length === right.length) {return 0;}
  return left.length < right.length ? -1 : 1;
}

function compareUtf8StringsFrom(left: string, right: string, index: number): number {
  let leftIndex = index;
  let rightIndex = index;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftPoint = codePointAtUtf8(left, leftIndex);
    const rightPoint = codePointAtUtf8(right, rightIndex);
    if (leftPoint !== rightPoint) {
      return leftPoint < rightPoint ? -1 : 1;
    }
    leftIndex += leftPoint > 0xffff ? 2 : 1;
    rightIndex += rightPoint > 0xffff ? 2 : 1;
  }
  if (leftIndex !== left.length) {
    return 1;
  }
  return rightIndex === right.length ? 0 : -1;
}
