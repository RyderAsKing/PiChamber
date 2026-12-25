import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';

export const GitEmptyState: React.FC<{ onOpenStashes: () => void }> = ({ onOpenStashes }) => (
  <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
    <Icon name="git-commit" className="mb-4 size-10 text-subtle-foreground" />
    <p className="mb-1 typography-ui-label font-semibold text-foreground">Working tree clean</p>
    <p className="mb-4 typography-meta text-muted-foreground">All changes have been committed</p>
    <Button type="button" variant="outline" size="sm" onClick={onOpenStashes}>Stashes</Button>
  </div>
);
