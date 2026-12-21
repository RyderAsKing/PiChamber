import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// Runs before every test file: PiChamber's data folder is a throwaway one, so
// no test can read or change the settings, sign-in, or sessions of a PiChamber
// installed on this machine.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-test-data-'));
process.env.PICHAMBER_DATA_DIR = dataDir;
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
