import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { version } from '../package.json';

const README = readFileSync(resolve(import.meta.dir, '../README.md'), 'utf8');
const EXAMPLE = /uses: sgerrand\/mermaid-validation-action@(\S+)/;

interface Example {
  line: number;
  ref: string | undefined;
  updatedOnRelease: boolean;
}

// Release Please only updates versions between these two markers. It ignores a
// start marker without a type, such as `x-release-please-start`.
function findExamples(markdown: string): Example[] {
  const examples: Example[] = [];
  let inBlock = false;
  markdown.split('\n').forEach((text, index) => {
    if (text.includes('x-release-please-start-version')) inBlock = true;
    if (text.includes('x-release-please-end')) inBlock = false;
    const match = text.match(EXAMPLE);
    if (match) {
      examples.push({
        line: index + 1,
        ref: match[1],
        updatedOnRelease: inBlock,
      });
    }
  });
  return examples;
}

describe('README examples', () => {
  const examples = findExamples(README);

  it('exist', () => {
    expect(examples).not.toBeEmpty();
  });

  it('use the current version', () => {
    const outdated = examples.filter(({ ref }) => ref !== `v${version}`);
    expect(outdated).toEqual([]);
  });

  it('are inside a block that Release Please updates', () => {
    const missed = examples.filter((example) => !example.updatedOnRelease);
    expect(missed).toEqual([]);
  });
});
