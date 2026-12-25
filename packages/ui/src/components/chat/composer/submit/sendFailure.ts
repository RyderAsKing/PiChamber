import { getPiSessionStore } from '@/apps/pi-session-store';
import { toast } from '@/components/ui';
import { errorMessage } from '@/lib/errorMessage';
import { describeSandboxSendError } from '@/lib/pi/sandboxText';

const TOO_LARGE = ['payload too large', '413', 'entity too large'];
/** Pi may well have the message; the connection banner speaks for these. */
const NO_ANSWER = [
    'timeout', 'timed out', 'may still be processing', 'being processed', 'failed to fetch', 'networkerror', 'network error',
];

/** Says why a message was not sent. Its text and files stay in the box. */
export function reportSendFailure(error: unknown, sessionId: string | null, hasFiles: boolean): void {
    const message = errorMessage(error, '');
    const normalized = message.toLowerCase();
    const says = (phrases: readonly string[]) => phrases.some((phrase) => normalized.includes(phrase));
    console.error('Message send failed:', message || error);

    const session = sessionId ? getPiSessionStore().getState().catalog.byId.get(sessionId) : undefined;
    const sandbox = describeSandboxSendError(error, {
        sandboxed: session?.sandboxed === true,
        pendingSwitch: session?.pendingSwitch,
    });
    if (sandbox) {
        toast.error('Message not sent', { description: sandbox });
    } else if (says(TOO_LARGE)) {
        toast.error('Attachments are too large to send. Please try reducing the number or size of images.');
    } else if (says(NO_ANSWER) || normalized === 'failed to send message') {
        if (hasFiles) toast.error('Failed to send attachments. Try fewer files or smaller images.');
    } else {
        toast.error(message && !normalized.includes('runtime changed')
            ? message
            : 'Message failed to send. Attachments remain available.');
    }
}
