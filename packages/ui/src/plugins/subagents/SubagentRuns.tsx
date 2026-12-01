import React from 'react';

import { ItemCard, ItemRow } from '@/components/extensions/ExtensionItems';
import type { SubagentRun } from './details';
import { runItem } from './runItem';

/*
 * Sub-agent runs drawn with the same card, row, tile and status as an
 * extension's items, so the plugin's runs and an extension's look alike.
 */

/** One sub-agent run as a card. Opens the run on its own when pressed. */
export function SubagentRunCard({ run, onOpen }: { run: SubagentRun; onOpen?: () => void }) {
  return <ItemCard item={runItem(run, 'run')} onOpen={onOpen} />;
}

/**
 * A finished run on one line: how it ended, who ran it, what it was asked,
 * and when. Opens the run on its own when pressed.
 */
export function SubagentRunRow({ run, time, onOpen }: { run: SubagentRun; time?: string; onOpen: () => void }) {
  return <ItemRow item={runItem(run, 'run', time)} onOpen={onOpen} />;
}

/** Cards side by side as space allows. */
export function SubagentRunGrid({ runs, onOpen }: { runs: SubagentRun[]; onOpen?: (index: number) => void }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2">
      {runs.map((run, index) => (
        <SubagentRunCard key={index} run={run} onOpen={onOpen ? () => onOpen(index) : undefined} />
      ))}
    </div>
  );
}
