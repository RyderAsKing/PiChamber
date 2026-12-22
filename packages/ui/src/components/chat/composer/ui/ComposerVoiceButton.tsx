import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { COMPOSER_ICON_CLASS, composerControlClass } from './footerControls';

export function ComposerVoiceButton({ isMobile, disabled, onStart }: { isMobile: boolean; disabled: boolean; onStart: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={composerControlClass(isMobile)}
      disabled={disabled}
      onClick={onStart}
      title="Start dictation"
      aria-label="Start dictation"
    >
      <Icon name="mic" className={COMPOSER_ICON_CLASS} />
    </Button>
  );
}
