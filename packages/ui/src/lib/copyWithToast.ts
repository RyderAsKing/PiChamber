import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';

/** Copies text and says how it went. `what` names it mid-sentence: "session ID", "branch name". */
export const copyWithToast = async (text: string, what: string): Promise<void> => {
  const { ok } = await copyTextToClipboard(text);
  if (ok) toast.success(`${what[0].toUpperCase()}${what.slice(1)} copied`);
  else toast.error(`Failed to copy ${what}`);
};
