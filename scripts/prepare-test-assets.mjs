import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The test compiler mirrors src under dist-test/src; copy the bundled rules
// asset once before any test file starts so no test writes a shared file.
const root = fileURLToPath(new URL('..', import.meta.url));
cpSync(`${root}rules`, `${root}dist-test/rules`, { recursive: true });
