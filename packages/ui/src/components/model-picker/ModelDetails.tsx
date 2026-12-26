import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { ModelMetadata } from '@/types';
import { modelFacts } from './modelFacts';

/** What is known about a model, for a tooltip. */
export const ModelDetails: React.FC<{ name: string; providerName: string; metadata: ModelMetadata | undefined }> = ({ name, providerName, metadata }) => {
  const facts = modelFacts(metadata);
  return (
    <div className="flex min-w-[220px] flex-col gap-2 typography-micro">
      <div className="flex flex-col">
        <span className="font-semibold text-foreground">{name}</span>
        <span className="text-muted-foreground">{providerName}</span>
      </div>
      {facts.length > 0 ? (
        <dl className="flex flex-col gap-1">
          {facts.map(({ label, value }) => (
            <div key={label} className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="flex items-center gap-1.5 font-medium text-foreground">
                {typeof value === 'string' ? value : value.map((item) => (
                  <span key={item.label} role="img" aria-label={item.label} title={item.label}>
                    <Icon name={item.icon} className="size-3.5" />
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
};
