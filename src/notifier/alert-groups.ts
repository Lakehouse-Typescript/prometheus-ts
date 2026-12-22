export class AlertGroups<T> {
  private readonly groups = new Map<string, ReadonlyMap<string, T>>();
  private readonly owners = new Map<string, Map<string, T>>();

  clear(): void {
    this.groups.clear();
    this.owners.clear();
  }

  replace(groupKey: string, next: ReadonlyMap<string, T>):
    ReadonlyMap<string, T | undefined> {
    const previous = this.groups.get(groupKey);
    const affected = new Set([...previous?.keys() ?? [], ...next.keys()]);
    if (next.size) {this.groups.set(groupKey, next);}
    else {this.groups.delete(groupKey);}

    for (const key of previous?.keys() ?? []) {
      if (next.has(key)) {continue;}
      const owners = this.owners.get(key);
      owners?.delete(groupKey);
      if (owners?.size === 0) {this.owners.delete(key);}
    }
    for (const [key, value] of next) {
      let owners = this.owners.get(key);
      if (!owners) {
        owners = new Map();
        this.owners.set(key, owners);
      }
      owners.set(groupKey, value);
    }

    const values = new Map<string, T | undefined>();
    for (const key of affected) {
      let value: T | undefined;
      for (const owner of this.owners.get(key)?.values() ?? []) {value = owner;}
      values.set(key, value);
    }
    return values;
  }
}
