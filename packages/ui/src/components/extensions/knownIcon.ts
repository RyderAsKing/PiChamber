import type { IconName } from '@/components/icon/icons';
import { iconSpriteData } from '@/components/icon/sprite';

/** Whether an extension's icon name is one this build draws. */
export const isKnownIcon = (name: string | undefined): name is IconName => (
    typeof name === 'string' && name.length > 0 && Object.hasOwn(iconSpriteData, name)
);
