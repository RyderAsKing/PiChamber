import React from 'react';
import { useProviderLogo } from '@/hooks/useProviderLogo';
import { getProjectMark } from '@/lib/projectIdentity';
import { cn } from '@/lib/utils';

interface ProviderLogoProps {
    providerId: string;
    alt?: string;
    className?: string;
}

export const ProviderLogo: React.FC<ProviderLogoProps> = ({
    providerId,
    alt,
    className,
}) => {
    const { src, onError, hasLogo } = useProviderLogo(providerId);

    if (!hasLogo || !src) {
        const label = providerId.trim();
        if (!label) return null;
        const mark = getProjectMark(label);
        return (
            <span
                aria-hidden="true"
                data-provider-logo="mark"
                data-provider-mark={mark.text}
                className={cn(
                    'provider-logo-mark inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-[25%]',
                    className,
                )}
                style={{
                    color: mark.color,
                    backgroundColor: `color-mix(in srgb, ${mark.color} 20%, transparent)`,
                }}
            />
        );
    }

    return (
        <img
            src={src}
            alt={alt || `${providerId} logo`}
            data-provider-logo="image"
            className={cn('dark:invert object-contain', className)}
            loading="eager"
            decoding="async"
            fetchPriority="high"
            draggable={false}
            onError={onError}
        />
    );
};
