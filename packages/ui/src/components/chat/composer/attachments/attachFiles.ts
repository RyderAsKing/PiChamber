import { toast } from '@/components/ui';
import { useInputStore } from '@/sync/input-store';

/** Attaches the files to the message being written, and says so when none could be. */
export async function attachFiles(files: Iterable<File>, failure = 'Failed to attach file'): Promise<void> {
  const attached = await Promise.all([...files].map(async (file) => {
    try {
      return await useInputStore.getState().addAttachedFile(file);
    } catch (error) {
      console.error('File attach failed', error);
      return false;
    }
  }));
  if (attached.length > 0 && !attached.includes(true)) toast.error(failure);
}
