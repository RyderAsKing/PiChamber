// The helper process of `detectPackageManager`: prints what it found as JSON.
import { detectPackageManagerNow } from './package-managers.js';

process.stdout.write(JSON.stringify(detectPackageManagerNow()));
