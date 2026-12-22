import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const TRANSACTION_FILE_NAME = 'linux-appimage-update.json';
const BACKUP_SUFFIX = '.previous';
const TEMP_SUFFIX = '.update.tmp';
const MAX_EXTRACT_MS = 120_000;

const isMissing = (error) => error?.code === 'ENOENT';

const assertAbsolutePath = (value, label) => {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return path.normalize(value);
};

const extractAppImage = async (appImagePath, cwd) => {
  const child = spawn(appImagePath, ['--appimage-extract'], {
    cwd,
    stdio: 'ignore',
    timeout: MAX_EXTRACT_MS,
    killSignal: 'SIGKILL',
  });
  const [code, signal] = await once(child, 'exit');
  if (code !== 0) {
    throw new Error(`The downloaded AppImage could not be extracted${signal ? ` (signal ${signal})` : ''}`);
  }
};

const checkAppImageContents = async (appImagePath) => {
  const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'pichamber-appimage-'));
  try {
    await extractAppImage(appImagePath, temporaryDirectory);

    const extractedRoot = path.join(temporaryDirectory, 'squashfs-root');
    const indexPath = path.join(extractedRoot, 'resources', 'web-dist', 'index.html');
    const indexInfo = await fsp.stat(indexPath);
    if (!indexInfo.isFile() || indexInfo.size === 0) {
      throw new Error('The downloaded AppImage is missing its packaged UI assets');
    }
    const launcherPath = path.join(extractedRoot, 'pichamber');
    const bundledBinaryPath = path.join(extractedRoot, 'pichamber-bin');
    const launcher = await fsp.readFile(launcherPath, 'utf8');
    const binaryInfo = await fsp.stat(bundledBinaryPath);
    if (!binaryInfo.isFile() || (binaryInfo.mode & 0o111) === 0 || !launcher.includes('--no-sandbox') || !launcher.includes('pichamber-bin')) {
      throw new Error('The downloaded AppImage does not contain the compatible Linux launcher');
    }
  } finally {
    await fsp.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => {});
  }
};

export const validateLinuxAppImage = async ({ appImagePath }) => {
  const candidate = assertAbsolutePath(appImagePath, 'AppImage path');
  let info;
  try {
    info = await fsp.stat(candidate);
  } catch {
    throw new Error(`The downloaded AppImage cannot be found at ${candidate}`);
  }
  if (!info.isFile() || info.size <= 0) {
    throw new Error(`The downloaded AppImage is not a valid file at ${candidate}`);
  }
  if ((info.mode & 0o111) === 0) {
    throw new Error(`The downloaded AppImage is not executable at ${candidate}`);
  }

  await checkAppImageContents(candidate);
};

const removeFile = (filePath) => fsp.rm(filePath, { force: true });

const writeTransaction = async (transactionPath, transaction) => {
  const temporaryPath = `${transactionPath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(temporaryPath, `${JSON.stringify(transaction)}\n`, { mode: 0o600 });
  await fsp.rename(temporaryPath, transactionPath);
};

const resolveTransactionPath = (appDataDirectory) => (
  path.join(assertAbsolutePath(appDataDirectory, 'App data directory'), TRANSACTION_FILE_NAME)
);

/** The update in progress for this AppImage, if there is one. */
const readTransaction = async (transactionPath, currentPath) => {
  try {
    const transaction = JSON.parse(await fsp.readFile(transactionPath, 'utf8'));
    return transaction?.currentPath === currentPath ? transaction : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`The Linux update recovery record is invalid at ${transactionPath}`);
  }
};

const fileExists = async (filePath) => {
  try {
    await fsp.stat(filePath);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
};

export const installLinuxAppImageUpdate = async ({
  currentPath,
  downloadedPath,
  appDataDirectory,
  version = '',
  validate = validateLinuxAppImage,
}) => {
  const current = assertAbsolutePath(currentPath, 'Current AppImage path');
  const downloaded = assertAbsolutePath(downloadedPath, 'Downloaded AppImage path');
  if (current === downloaded) {
    throw new Error('The downloaded update must not be the running AppImage');
  }

  await validate({ appImagePath: downloaded });

  let currentInfo;
  try {
    currentInfo = await fsp.stat(current);
  } catch {
    throw new Error(`The running AppImage cannot be found at ${current}`);
  }
  if (!currentInfo.isFile()) {
    throw new Error(`The running AppImage is not a regular file at ${current}`);
  }

  const now = Date.now();
  const temporaryPath = path.join(path.dirname(current), `.${path.basename(current)}-${process.pid}-${now}${TEMP_SUFFIX}`);
  const defaultBackupPath = `${current}${BACKUP_SUFFIX}`;
  const backupPath = await fileExists(defaultBackupPath) ? `${defaultBackupPath}.${now}` : defaultBackupPath;
  const transactionPath = resolveTransactionPath(appDataDirectory);

  await fsp.mkdir(path.dirname(transactionPath), { recursive: true });
  await fsp.copyFile(downloaded, temporaryPath);
  await fsp.chmod(temporaryPath, 0o755);

  const transaction = {
    currentPath: current,
    backupPath,
    version,
    phase: 'staged',
    attempts: 0,
  };
  await writeTransaction(transactionPath, transaction);

  try {
    // Keep the last known-good image until the replacement has started
    // successfully. The final rename below is atomic on the same filesystem,
    // so desktop shortcuts keep pointing at the same path.
    await fsp.copyFile(current, backupPath);
    await fsp.chmod(backupPath, currentInfo.mode & 0o7777);
    await fsp.rename(temporaryPath, current);
    await writeTransaction(transactionPath, { ...transaction, phase: 'installed' });
  } catch (error) {
    await removeFile(temporaryPath);
    await removeFile(transactionPath);
    throw new Error(`Could not install the downloaded AppImage: ${error instanceof Error ? error.message : error}`);
  }

  return { currentPath: current, backupPath, transactionPath, version };
};

const restoreBackup = async (currentPath, backupPath) => {
  const temporaryPath = `${currentPath}.${process.pid}.${Date.now()}.restore.tmp`;
  const { mode } = await fsp.stat(backupPath);
  await fsp.copyFile(backupPath, temporaryPath);
  await fsp.chmod(temporaryPath, mode & 0o7777);
  await fsp.rename(temporaryPath, currentPath);
  await removeFile(backupPath);
};

/**
 * Called early on every start. The first start after an update only counts the
 * attempt; if that start never confirmed the update, the next one puts the
 * previous AppImage back.
 */
export const recoverLinuxAppImageUpdate = async ({ appImagePath, appDataDirectory }) => {
  const current = assertAbsolutePath(appImagePath, 'AppImage path');
  const transactionPath = resolveTransactionPath(appDataDirectory);
  const transaction = await readTransaction(transactionPath, current);
  if (!transaction) return { pending: false, recovered: false };

  const backupPath = transaction.backupPath || `${current}${BACKUP_SUFFIX}`;
  const canRestore = await fileExists(backupPath);
  if (canRestore && transaction.phase === 'installed' && !transaction.attempts) {
    await writeTransaction(transactionPath, { ...transaction, attempts: 1 });
    return { pending: true, recovered: false, version: transaction.version };
  }
  if (canRestore) await restoreBackup(current, backupPath);
  await removeFile(transactionPath);
  return { pending: false, recovered: canRestore };
};

export const confirmLinuxAppImageUpdate = async ({ appImagePath, appDataDirectory }) => {
  const current = assertAbsolutePath(appImagePath, 'AppImage path');
  const transactionPath = resolveTransactionPath(appDataDirectory);
  const transaction = await readTransaction(transactionPath, current);
  if (!transaction) return false;
  if (transaction.backupPath) await removeFile(transaction.backupPath);
  await removeFile(transactionPath);
  return true;
};
