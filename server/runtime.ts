import path from 'path';
import { fileURLToPath } from 'url';

/** Repository root (this file lives in <root>/server). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
