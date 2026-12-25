import type { Connection } from './connection';
import type { SessionStoreCore } from './core';
import type { DaemonResets } from './daemon-resets';
import type { DirectoryLists } from './directory-lists';
import type { DraftEvents } from './draft-events';
import type { Events } from './events';
import type { Focus } from './focus';
import type { PendingInputs } from './pending-input';
import type { Prompts } from './prompts';
import type { SessionActivity } from './session-activity';
import type { SessionChanges } from './session-changes';
import type { SessionTracks } from './session-tracks';
import type { StreamEpochs } from './stream-epochs';
import type { SyncRecovery } from './sync-recovery';
import type { Transcripts } from './transcripts';

/** The parts of the session store. Each names the ones it uses in its constructor. */
export interface SessionStoreModules {
  core: SessionStoreCore;
  tracks: SessionTracks;
  epochs: StreamEpochs;
  activity: SessionActivity;
  drafts: DraftEvents;
  pendingInput: PendingInputs;
  resets: DaemonResets;
  recovery: SyncRecovery;
  lists: DirectoryLists;
  transcripts: Transcripts;
  events: Events;
  changes: SessionChanges;
  prompts: Prompts;
  connection: Connection;
  focus: Focus;
}
