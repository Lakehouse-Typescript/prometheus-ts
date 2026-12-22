import { readFile } from 'node:fs/promises';
import { parsePrometheusYaml as parseYaml } from '../util/prometheus-yaml.js';

export type FileTargetGroup = Readonly<{
  targets: readonly string[];
  labels: Readonly<Record<string, string>>;
}>;

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${context} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

export function parseTargetGroups(
  value: unknown,
  context: string,
  options: Readonly<{ rejectUnknownFields?: boolean }> = {},
): readonly FileTargetGroup[] {
  const rejectUnknownFields = options.rejectUnknownFields ?? true;
  if (!Array.isArray(value)) {throw new TypeError(`${context} must contain a sequence of target groups`);}
  return Object.freeze(value.map((input, groupIndex): FileTargetGroup => {
    const groupContext = `${context}[${groupIndex}]`;
    const record = asRecord(input, groupContext);
    if (rejectUnknownFields) {
      for (const name of Object.keys(record)) {
        if (name !== 'targets' && name !== 'labels') {
          throw new TypeError(`${groupContext}.${name} is not a supported target-group field`);
        }
      }
    }
    const rawTargets = record.targets ?? [];
    if (!Array.isArray(rawTargets)) {
      throw new TypeError(`${groupContext}.targets must be a sequence`);
    }
    const targets = rawTargets.map((target, targetIndex) => {
      if (typeof target !== 'string' || target.length === 0) {
        throw new TypeError(`${groupContext}.targets[${targetIndex}] must be a non-empty string`);
      }
      return target;
    });
    const rawLabels = record.labels;
    if (rawLabels !== undefined && (typeof rawLabels !== 'object' || rawLabels === null || Array.isArray(rawLabels))) {
      throw new TypeError(`${groupContext}.labels must be a mapping`);
    }
    const labels: Record<string, string> = {};
    for (const [name, value] of Object.entries(rawLabels ?? {})) {
      if (typeof value !== 'string') {throw new TypeError(`${groupContext}.labels.${name} must be a string`);}
      labels[name] = value;
    }
    return Object.freeze({ targets: Object.freeze(targets), labels: Object.freeze(labels) });
  }));
}

export async function readFileTargetGroups(path: string): Promise<readonly FileTargetGroup[]> {
  const source = await readFile(path, 'utf8');
  return parseTargetGroups(parseYaml(source), path);
}
