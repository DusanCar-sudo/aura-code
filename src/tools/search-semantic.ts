import { extractSemanticContext } from '../perception/semantic-search.js';
import { resolveToolPath, PathJailError } from '../safety/path-jail.js';

export interface SearchSemanticInput {
  path: string;
  query?: string;
}

export function searchSemantic(input: SearchSemanticInput, cwd: string): string {
  let filePath: string;
  try {
    filePath = resolveToolPath(cwd, input.path);
  } catch (e) {
    if (e instanceof PathJailError) return `Error: ${e.message}`;
    throw e;
  }

  return extractSemanticContext(filePath, input.query);
}
