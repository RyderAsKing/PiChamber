/**
 * Every call the shared UI makes to the public `/api/pi/` API, through the
 * `piClient` singleton. A failed call rejects, so it never looks like an
 * empty answer; what a call changes arrives through the event stream
 * (`transport.ts`), not in its answer.
 */

import { runtimeUpload, type RuntimeUploadProgress } from '@/lib/runtime-upload';
import { getRuntimeKey } from '@/lib/runtime-switch';
import {
  assertRuntimeUnchanged,
  errorOfResponse,
  PiRequestError,
  request,
  type PiClientScope,
  type RequestOptions,
} from './client-request';
import {
  isValidPendingInputList,
  type PiBashInput,
  type PiChamberDefaultsUpdateInput,
  type PiCommandListResponse,
  type PiCompactInput,
  type PiEngineListResponse,
  type PiError,
  type PiExtensionConfigResponse,
  type PiExtensionConfigWrite,
  type PiExtensionDialogResponseInput,
  type PiExtensionPackageInstall,
  type PiExtensionPackageInstallResponse,
  type PiExtensionPalette,
  type PiExtensionSurfaceViewport,
  type PiMarketplaceFeaturedResponse,
  type PiMarketplacePackageDetail,
  type PiMarketplaceSearchResponse,
  type PiMarketplaceVersionsResponse,
  type PiPendingInputListResponse,
  type PiPluginListResponse,
  type PiPluginSessionStateInput,
  type PiPluginSessionStateResponse,
  type PiPluginSessionStateUpdate,
  type PiPluginStateInput,
  type PiPluginView,
  type PiProjectListResponse,
  type PiProjectSandboxListResponse,
  type PiProjectSandboxState,
  type PiProjectSandboxUpdate,
  type PiPromptInput,
  type PiPromptResult,
  type PiPromptTemplateCreateInput,
  type PiPromptTemplateUpdateInput,
  type PiProviderAddModelInput,
  type PiProviderConfigResponse,
  type PiProviderListResponse,
  type PiProviderLoginInput,
  type PiProviderLoginResponse,
  type PiProviderSetModelsInput,
  type PiResourceListResponse,
  type PiResourceUpdateInput,
  type PiRuntimeHealth,
  type PiSandboxDefaults,
  type PiSandboxDefaultsUpdate,
  type PiSandboxProfile,
  type PiSandboxStatusResponse,
  type PiSendKind,
  type PiSendReceiptInput,
  type PiSendReceiptResult,
  type PiSessionCreateInput,
  type PiSessionDetailResponse,
  type PiSessionListResponse,
  type PiSessionMessagesResponse,
  type PiSessionNavigateResponse,
  type PiSessionShelfEntry,
  type PiSessionShelfInput,
  type PiSessionShelfResponse,
  type PiSessionTreeResponse,
  type PiSettingsSnapshot,
  type PiSettingsUpdateInput,
  type PiSettingsUpdateResponse,
  type PiSnippetCreateInput,
  type PiSnippetListResponse,
  type PiSnippetUpdateInput,
  type PiTerminalColors,
  isValidSessionShelfEntry,
  isValidSessionShelfResponse,
} from './protocol';
import { invalidateResourcesCache, readResources } from './resources-cache';
import {
  assertSendEpochCurrent,
  isDefiniteSendRejection,
  isValidPromptResult,
  toSendUnconfirmedError,
} from './send-outcome';
import { fetchPiRuntimeHealth } from './transport';
import type { PiAttachment, PiModelRef, PiSessionId, PiThinkingLevel } from './types';

export { PiRequestError, type PiClientScope } from './client-request';
export { invalidateResourcesCache } from './resources-cache';
export { PiSendUnconfirmedError } from './send-outcome';

/** For calls that can start a project's sandbox daemon, which the server allows 45 s. */
const SANDBOX_START_TIMEOUT_MS = 60_000;
/** Package installs and updates wait on npm, for which the server allows 10 minutes. */
const PACKAGE_WRITE_TIMEOUT_MS = 11 * 60 * 1000;
/** A title is one short model round trip, which the server allows 45 s. */
const TITLE_GENERATION_TIMEOUT_MS = 50_000;

const sessionPath = (sessionId: PiSessionId, action = ''): string => (
  `/sessions/${encodeURIComponent(sessionId)}${action}`
);

const providerPath = (providerId: string, action: string): string => (
  `/providers/${encodeURIComponent(providerId)}${action}`
);

export class PiService {
  private currentDirectory: string | undefined;

  /** Set the directory context for non-scoped calls. */
  setDirectory(directory: string | undefined): void {
    this.currentDirectory = directory;
  }

  private directoryOf(scope?: PiClientScope): string | undefined {
    return scope?.directory ?? this.currentDirectory;
  }

  /** Runtime health — ready vs unavailable, never a synthetic idle state. */
  async health(scope?: PiClientScope): Promise<PiRuntimeHealth> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const health = await fetchPiRuntimeHealth(undefined, scope?.runtimeKey);
    const { protocolVersion, state, capabilities } = health;
    return state === 'ready'
      ? { protocolVersion, state, capabilities, streamEpoch: health.streamEpoch }
      : { protocolVersion, state, capabilities, error: health.error as PiError | undefined };
  }

  // ----- Projects ---------------------------------------------------------

  listProjects(scope?: PiClientScope): Promise<PiProjectListResponse> {
    return request('GET', '/projects', scope);
  }

  selectProject(directory: string, scope?: PiClientScope): Promise<{ directory: string }> {
    return request('POST', '/projects/select', scope, { body: { directory } });
  }

  // ----- Sessions ---------------------------------------------------------

  listSessions(scope?: PiClientScope): Promise<PiSessionListResponse> {
    return request('GET', '/sessions', scope, { query: { directory: this.directoryOf(scope) } });
  }

  /**
   * Every session with pending input, across all directories. A 404 means an
   * older server without the endpoint, not that nothing is pending.
   */
  async listPendingInput(scope?: PiClientScope): Promise<PiPendingInputListResponse> {
    const result = await request<unknown>('GET', '/sessions/pending-input', scope);
    if (!isValidPendingInputList(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed pending-input list');
    }
    return result;
  }

  createSession(input: PiSessionCreateInput, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('POST', '/sessions', scope, { body: input, timeoutMs: SANDBOX_START_TIMEOUT_MS });
  }

  getSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('GET', sessionPath(sessionId), scope, {
      query: { directory: this.directoryOf(scope) },
      timeoutMs: SANDBOX_START_TIMEOUT_MS,
    });
  }

  getSessionMessages(
    sessionId: PiSessionId,
    input: { before?: string; limit?: number },
    scope?: PiClientScope,
  ): Promise<PiSessionMessagesResponse> {
    return request('GET', sessionPath(sessionId, '/messages'), scope, {
      query: { directory: this.directoryOf(scope), before: input.before, limit: input.limit },
      timeoutMs: SANDBOX_START_TIMEOUT_MS,
    });
  }

  async renameSession({ sessionId, title }: { sessionId: PiSessionId; title: string }, scope?: PiClientScope): Promise<void> {
    await request('PATCH', sessionPath(sessionId), scope, { body: { sessionId, title }, retry: true });
  }

  /**
   * Rewrite a session's title from its first request and recent conversation,
   * with the small model or else the session's own. The server persists it and
   * publishes `session.updated`, so this call only reports the new title. It
   * replaces the current title.
   */
  generateSessionTitle(sessionId: PiSessionId, scope?: PiClientScope): Promise<{ title: string }> {
    return request('POST', sessionPath(sessionId, '/generate-title'), scope, {
      query: { directory: scope?.directory },
      timeoutMs: TITLE_GENERATION_TIMEOUT_MS,
    });
  }

  /** Stop a draft session's runtime. Any other session is left alone (`false`). */
  async discardDraftSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<boolean> {
    const result = await request<{ discarded?: unknown }>('POST', sessionPath(sessionId, '/discard-draft'), scope, {
      query: { directory: scope?.directory },
    });
    return result?.discarded === true;
  }

  async deleteSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<boolean> {
    try {
      await request('DELETE', sessionPath(sessionId), scope, { query: { directory: scope?.directory }, retry: true });
    } catch (error) {
      const isAlreadyDeleted = error instanceof PiRequestError && error.status === 404;
      if (!isAlreadyDeleted) throw error;
    }
    return true;
  }

  async archiveSession({ sessionId, archived }: { sessionId: PiSessionId; archived: boolean }, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/archive'), scope, {
      body: { sessionId, archived, directory: scope?.directory || undefined },
      retry: true,
    });
  }

  /** Every session's sidebar shelf state on this server (PiChamber metadata). */
  async getSessionShelf(scope?: PiClientScope): Promise<PiSessionShelfResponse> {
    const result = await request<unknown>('GET', '/session-shelf', scope);
    if (!isValidSessionShelfResponse(result)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf');
    }
    return result;
  }

  /** Snooze or wake a session. Returns its entry after the write. */
  async setSessionShelf(input: PiSessionShelfInput, scope?: PiClientScope): Promise<PiSessionShelfEntry | null> {
    const { sessionId, ...patch } = input;
    const result = await request<{ entry: unknown }>('POST', sessionPath(sessionId, '/shelf'), scope, {
      body: { ...patch, directory: scope?.directory || undefined },
    });
    const entry = result?.entry;
    if (entry !== null && !isValidSessionShelfEntry(entry)) {
      throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed session shelf entry');
    }
    return entry;
  }

  getSessionTree(sessionId: PiSessionId, scope?: PiClientScope): Promise<PiSessionTreeResponse> {
    return request('GET', sessionPath(sessionId, '/tree'), scope);
  }

  navigateSession(sessionId: PiSessionId, messageId: string, scope?: PiClientScope): Promise<PiSessionNavigateResponse> {
    return request('POST', sessionPath(sessionId, '/navigate'), scope, { body: { messageId } });
  }

  forkSession({ sessionId, messageId }: { sessionId: PiSessionId; messageId?: string }, scope?: PiClientScope): Promise<PiSessionDetailResponse> {
    return request('POST', sessionPath(sessionId, '/fork'), scope, {
      body: { sessionId, messageId: messageId || undefined },
      timeoutMs: SANDBOX_START_TIMEOUT_MS,
    });
  }

  // ----- Session operations ----------------------------------------------

  /**
   * Sends go out once: after a lost reply the daemon may already run the
   * turn. A send with an `operationId` then looks up its receipt, and returns
   * it when the daemon accepted the send. A refusal rejects with
   * `PiRequestError`, an unknown outcome with `PiSendUnconfirmedError`.
   */
  sendPrompt(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('prompt', input, '/prompt', scope);
  }

  sendSteer(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('steer', input, '/steer', scope);
  }

  sendFollowUp(input: PiPromptInput, scope?: PiClientScope): Promise<PiPromptResult> {
    return this.sendWithReceipt('followUp', input, '/follow-up', scope);
  }

  /** What the daemon knows about an earlier send. Never sends it again. */
  async getSendReceipt(input: PiSendReceiptInput, scope?: PiClientScope): Promise<PiSendReceiptResult> {
    const { sessionId, kind, operationId } = input;
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const streamEpoch = assertSendEpochCurrent(runtimeKey, sessionId, input.streamEpoch ?? scope?.streamEpoch);
    const result = await request<{ status?: unknown; receipt?: unknown } | null>(
      'POST',
      sessionPath(sessionId, '/send-receipt'),
      { runtimeKey },
      { body: { kind, operationId, streamEpoch }, query: { directory: this.directoryOf(scope) }, retry: true },
    );
    assertSendEpochCurrent(runtimeKey, sessionId, streamEpoch);
    const status = result?.status;
    if (status === 'accepted' && isValidPromptResult(result?.receipt)) {
      return { status, receipt: result.receipt };
    }
    if (status === 'pending' || status === 'expired' || status === 'unknown') {
      return { status };
    }
    throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send receipt');
  }

  private async sendWithReceipt(
    kind: PiSendKind,
    input: PiPromptInput,
    action: string,
    scope?: PiClientScope,
  ): Promise<PiPromptResult> {
    const { sessionId, operationId } = input;
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    let streamEpoch: string;
    try {
      assertRuntimeUnchanged(runtimeKey);
      streamEpoch = assertSendEpochCurrent(runtimeKey, sessionId, scope?.streamEpoch);
    } catch (error) {
      throw toSendUnconfirmedError(error);
    }
    try {
      const result = await request<unknown>('POST', sessionPath(sessionId, action), { runtimeKey }, {
        body: { ...input, streamEpoch },
        query: { directory: this.directoryOf(scope) },
        timeoutMs: SANDBOX_START_TIMEOUT_MS,
      });
      if (!isValidPromptResult(result)) {
        throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH', 'Malformed send response');
      }
      assertSendEpochCurrent(runtimeKey, sessionId, streamEpoch);
      return result;
    } catch (error) {
      if (isDefiniteSendRejection(error)) throw error;
      const isStaleEpoch = error instanceof PiRequestError && error.code === 'STALE_STREAM_EPOCH';
      if (operationId && !isStaleEpoch) {
        // A failed lookup never masks the original send outcome.
        const lookup = await this.getSendReceipt(
          { sessionId, kind, operationId, streamEpoch },
          { ...scope, runtimeKey },
        ).catch(() => null);
        if (lookup?.status === 'accepted') return lookup.receipt;
      }
      throw toSendUnconfirmedError(error);
    }
  }

  async abortSession(sessionId: PiSessionId, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/abort'), scope, { retry: true });
  }

  async setSessionModel({ sessionId, model }: { sessionId: PiSessionId; model: PiModelRef }, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/model'), scope, { body: { sessionId, model }, retry: true });
  }

  async setSessionThinking({ sessionId, thinking }: { sessionId: PiSessionId; thinking: PiThinkingLevel }, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/thinking'), scope, { body: { sessionId, thinking }, retry: true });
  }

  async compactSession(input: PiCompactInput, scope?: PiClientScope): Promise<void> {
    const result = await request<{ accepted?: unknown }>('POST', sessionPath(input.sessionId, '/compact'), scope, { body: input });
    if (result.accepted !== true) throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
  }

  /** Starts a user shell command. Acceptance is not completion: output and
   *  the recorded result arrive as `session.bash*` events. */
  async runBash(input: PiBashInput, scope?: PiClientScope): Promise<{ id: string }> {
    const result = await request<{ accepted?: unknown; id?: unknown }>('POST', sessionPath(input.sessionId, '/bash'), scope, {
      body: {
        command: input.command,
        excludeFromContext: input.excludeFromContext || undefined,
        clientId: input.clientId || undefined,
      },
    });
    if (result?.accepted !== true || typeof result.id !== 'string') throw new PiRequestError('DAEMON_PROTOCOL_MISMATCH');
    return { id: result.id };
  }

  async abortBash(sessionId: PiSessionId, scope?: PiClientScope): Promise<void> {
    await request('POST', sessionPath(sessionId, '/bash/abort'), scope, { retry: true });
  }

  // ----- Providers --------------------------------------------------------

  listProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    return request('GET', '/providers', scope, { query: { directory: scope?.directory } });
  }

  listEngines(scope?: PiClientScope): Promise<PiEngineListResponse> {
    return request('GET', '/engines', scope);
  }

  refreshProviders(scope?: PiClientScope): Promise<PiProviderListResponse> {
    return request('POST', '/providers/refresh', scope, {
      body: scope?.directory ? { directory: scope.directory } : undefined,
    });
  }

  loginProvider(input: PiProviderLoginInput, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('POST', providerPath(input.providerId, '/login'), scope, { body: input });
  }

  getProviderLogin(providerId: string, loginId: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('GET', providerPath(providerId, `/login/${encodeURIComponent(loginId)}`), scope);
  }

  respondProviderLogin(providerId: string, loginId: string, value: string, scope?: PiClientScope): Promise<PiProviderLoginResponse> {
    return request('POST', providerPath(providerId, `/login/${encodeURIComponent(loginId)}/respond`), scope, { body: { value } });
  }

  async logoutProvider(providerId: string, scope?: PiClientScope): Promise<void> {
    await request('POST', providerPath(providerId, '/logout'), scope, { body: { providerId } });
  }

  getProviderConfig(providerId: string, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('GET', providerPath(providerId, '/config'), scope);
  }

  setProviderModels(input: PiProviderSetModelsInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('PUT', providerPath(input.providerId, '/models'), scope, { body: input });
  }

  addProviderModel(input: PiProviderAddModelInput, scope?: PiClientScope): Promise<PiProviderConfigResponse> {
    return request('POST', providerPath(input.providerId, '/models'), scope, { body: input.model });
  }

  // ----- Project sandboxes -----------------------------------------------

  /** Sandbox launchers on this server and whether each can run. */
  getSandboxStatus(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    return request('GET', '/sandbox', scope);
  }

  /** Probe the launchers again (after installing one, say). */
  recheckSandbox(scope?: PiClientScope): Promise<PiSandboxStatusResponse> {
    return request('POST', '/sandbox/recheck', scope);
  }

  listProjectSandboxes(scope?: PiClientScope): Promise<PiProjectSandboxListResponse> {
    return request('GET', '/sandbox/projects', scope);
  }

  async getSandboxDefaults(scope?: PiClientScope): Promise<PiSandboxDefaults> {
    return (await request<{ defaults: PiSandboxDefaults }>('GET', '/sandbox/defaults', scope)).defaults;
  }

  /** Save the sandbox default. Send only the fields that changed; the server keeps the rest. Returns it and every project's state after it applied. */
  setSandboxDefaults(
    defaults: PiSandboxDefaultsUpdate,
    scope?: PiClientScope,
  ): Promise<{ defaults: PiSandboxDefaults; projects: PiProjectSandboxState[] }> {
    return request('PUT', '/sandbox/defaults', scope, { body: defaults });
  }

  /** Change the given fields of one project's sandbox setting; the server
   *  keeps the rest. Returns its state after the write. */
  async setProjectSandbox(projectId: string, update: PiProjectSandboxUpdate, scope?: PiClientScope): Promise<PiProjectSandboxState> {
    const path = `/sandbox/projects/${encodeURIComponent(projectId)}`;
    return (await request<{ project: PiProjectSandboxState }>('PUT', path, scope, { body: update })).project;
  }

  /** The launcher profile sandboxes run under on this server, or null when
   *  the server's platform has none. */
  getSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('GET', scope);
  }

  /** Save `content` as the custom profile. Refused with
   *  `INVALID_SANDBOX_PROFILE` (and `messages`) when nono does not accept it. */
  saveSandboxProfile(content: string, scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('PUT', scope, { content });
  }

  /** Remove the custom profile, so sandboxes use the built-in one again. */
  resetSandboxProfile(scope?: PiClientScope): Promise<PiSandboxProfile | null> {
    return this.sandboxProfile('DELETE', scope);
  }

  private async sandboxProfile(
    method: 'GET' | 'PUT' | 'DELETE',
    scope?: PiClientScope,
    body?: { content: string },
  ): Promise<PiSandboxProfile | null> {
    return (await request<{ profile: PiSandboxProfile | null }>(method, '/sandbox/profile', scope, { body })).profile;
  }

  // ----- Pi settings ------------------------------------------------------

  getSettings(scope?: PiClientScope): Promise<PiSettingsSnapshot> {
    return request('GET', '/settings', scope);
  }

  setPiSettings(input: PiSettingsUpdateInput, scope?: PiClientScope): Promise<PiSettingsUpdateResponse> {
    return request('PUT', '/settings/pi', scope, { body: input });
  }

  setPiChamberDefaults(input: PiChamberDefaultsUpdateInput, scope?: PiClientScope): Promise<Pick<PiSettingsSnapshot, 'pichamber'>> {
    return request('PUT', '/settings/defaults', scope, { body: input });
  }

  // ----- Resources --------------------------------------------------------

  async listResources(scope?: PiClientScope): Promise<PiResourceListResponse> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const directory = scope?.directory;
    return readResources({
      runtimeKey,
      directory,
      reload: scope?.reload,
      load: () => request('GET', '/resources', scope, { query: { directory } }),
    });
  }

  listCommands(directory?: string, scope?: PiClientScope): Promise<PiCommandListResponse> {
    return request('GET', '/commands', scope, { query: { directory } });
  }

  listSnippets(directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('GET', '/snippets', scope, { query: { directory } });
  }

  createSnippet(input: PiSnippetCreateInput, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('POST', '/snippets', scope, { body: input });
  }

  updateSnippet(snippetId: string, input: PiSnippetUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('PUT', `/snippets/${encodeURIComponent(snippetId)}`, scope, { body: input, query: { directory } });
  }

  deleteSnippet(snippetId: string, directory?: string, scope?: PiClientScope): Promise<PiSnippetListResponse> {
    return request('DELETE', `/snippets/${encodeURIComponent(snippetId)}`, scope, { query: { directory } });
  }

  updateResource(input: PiResourceUpdateInput, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('PUT', `/${encodeURIComponent(input.resourceId)}`, scope, {
      body: input,
      query: { directory: input.directory ?? scope?.directory },
    });
  }

  createPromptTemplate(input: PiPromptTemplateCreateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('POST', '/prompts', scope, {
      body: input,
      query: { directory: directory ?? input.directory ?? scope?.directory },
    });
  }

  updatePromptTemplate(resourceId: string, input: PiPromptTemplateUpdateInput, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('PUT', `/prompts/${encodeURIComponent(resourceId)}`, scope, {
      body: input,
      query: { directory: directory ?? input.directory ?? scope?.directory },
    });
  }

  deletePromptTemplate(resourceId: string, directory?: string, scope?: PiClientScope): Promise<PiResourceListResponse> {
    return this.writeResource('DELETE', `/prompts/${encodeURIComponent(resourceId)}`, scope, {
      query: { directory: directory ?? scope?.directory },
    });
  }

  private async writeResource(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    scope: PiClientScope | undefined,
    options: RequestOptions,
  ): Promise<PiResourceListResponse> {
    const runtimeKey = scope?.runtimeKey ?? getRuntimeKey();
    const response = await request<PiResourceListResponse>(method, `/resources${path}`, scope, options);
    invalidateResourcesCache(runtimeKey);
    return response;
  }

  // ----- Attachments ------------------------------------------------------

  async uploadAttachment(
    file: Blob,
    input: { filename: string; mime: string; signal?: AbortSignal; onProgress?: (progress: RuntimeUploadProgress) => void },
    scope?: PiClientScope,
  ): Promise<PiAttachment & { expiresAt: number }> {
    assertRuntimeUnchanged(scope?.runtimeKey);
    const response = await runtimeUpload('/api/pi/attachments', file, input);
    if (!response.ok) throw await errorOfResponse(response, 'ATTACHMENT_FAILED');
    const result = (await response.json()) as { attachment: PiAttachment & { expiresAt: number } };
    assertRuntimeUnchanged(scope?.runtimeKey);
    return result.attachment;
  }

  async deleteAttachment(id: string, scope?: PiClientScope): Promise<void> {
    await request('DELETE', `/attachments/${encodeURIComponent(id)}`, scope);
  }

  // ----- Plugins ----------------------------------------------------------

  /** Plugins with their state resolved for `directory` (global values when omitted). */
  listPlugins(directory?: string, scope?: PiClientScope): Promise<PiPluginListResponse> {
    return request('GET', '/plugins', scope, { query: { directory } });
  }

  /** Turn a plugin on or off. Its agent half follows at the next safe edge. */
  setPluginEnabled(id: string, enabled: boolean, scope?: PiClientScope): Promise<PiPluginView> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}`, scope, { body: { enabled } });
  }

  /** Set one plugin state value; the reply is resolved for `input.directory`. */
  setPluginState(id: string, input: PiPluginStateInput, scope?: PiClientScope): Promise<PiPluginView> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}/state`, scope, { body: input });
  }

  /** A session's own plugin values (composer switches). */
  getPluginSessionState(sessionId: string, scope?: PiClientScope): Promise<PiPluginSessionStateResponse> {
    return request('GET', `/plugins${sessionPath(sessionId)}`, scope);
  }

  /** Set or clear (`value: null`) one session's own plugin value. */
  setPluginSessionState(id: string, sessionId: string, input: PiPluginSessionStateInput, scope?: PiClientScope): Promise<PiPluginSessionStateUpdate> {
    return request('PUT', `/plugins/${encodeURIComponent(id)}${sessionPath(sessionId)}`, scope, { body: input });
  }

  // ----- Extensions -------------------------------------------------------

  /**
   * Extensions and packages Pi knows for `directory` (global only when
   * omitted), with whether each loads. Reading never installs anything.
   */
  getExtensionConfig(directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('GET', '/extensions/config', scope, { query: { directory } });
  }

  /**
   * Turn an extension on or off globally, or set a project's override. The
   * answer is the fresh list; `deferred` when a busy session delays it.
   */
  setExtensionConfig(id: string, input: PiExtensionConfigWrite, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('PUT', `/extensions/config/${encodeURIComponent(id)}`, scope, { body: input });
  }

  /**
   * Remove an installed package (what `pi remove` does). A project package
   * needs its `directory`. The answer is the fresh list.
   */
  removeExtensionPackage(id: string, directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('DELETE', `/extensions/packages/${encodeURIComponent(id)}`, scope, { query: { directory } });
  }

  /**
   * Install an npm package (what `pi install npm:<name>` does, or with `-l`
   * for a project). npm can take minutes; the answer is the fresh list.
   */
  installExtensionPackage(input: PiExtensionPackageInstall, scope?: PiClientScope): Promise<PiExtensionPackageInstallResponse> {
    return request('POST', '/extensions/packages', scope, { body: input, timeoutMs: PACKAGE_WRITE_TIMEOUT_MS });
  }

  /** Update an installed npm or git package (what `pi update <source>` does). */
  updateExtensionPackage(id: string, directory?: string, scope?: PiClientScope): Promise<PiExtensionConfigResponse> {
    return request('POST', `/extensions/packages/${encodeURIComponent(id)}/update`, scope, {
      query: { directory },
      timeoutMs: PACKAGE_WRITE_TIMEOUT_MS,
    });
  }

  // ----- Marketplace -----------------------------------------------------

  /** One page of Pi packages on npm; `from` is the previous page's `nextFrom`. */
  searchMarketplace(
    input: { query?: string; from?: number; pichamberOnly?: boolean },
    scope?: PiClientScope,
  ): Promise<PiMarketplaceSearchResponse> {
    return request('GET', '/marketplace/search', scope, {
      query: { q: input.query, from: input.from || undefined, pichamber: input.pichamberOnly ? '1' : undefined },
    });
  }

  getMarketplaceFeatured(scope?: PiClientScope): Promise<PiMarketplaceFeaturedResponse> {
    return request('GET', '/marketplace/featured', scope);
  }

  getMarketplacePackage(name: string, scope?: PiClientScope): Promise<PiMarketplacePackageDetail> {
    return request('GET', '/marketplace/package', scope, { query: { name } });
  }

  /** Latest versions of npm packages, for update checks. */
  getMarketplaceVersions(names: string[], scope?: PiClientScope): Promise<PiMarketplaceVersionsResponse> {
    return request('GET', '/marketplace/versions', scope, { query: { names: names.join(',') } });
  }

  /**
   * Pi's colours for extension surfaces drawn with these terminal colours:
   * Pi's system theme generated from them, or the user's named Pi theme.
   */
  getExtensionPalette(terminal: PiTerminalColors, scope?: PiClientScope): Promise<PiExtensionPalette> {
    return request('POST', '/extensions/palette', scope, { body: { terminal }, retry: true });
  }

  /** Answer a blocking extension dialog. Omit all answer fields to cancel. */
  async respondToExtensionDialog(input: PiExtensionDialogResponseInput, scope?: PiClientScope): Promise<void> {
    await request('POST', '/extensions/respond', scope, { body: input });
  }

  /**
   * Click on a composer control an extension declared: ask for `value` (a
   * toggle's new boolean, a cycle option's value, nothing for an action).
   * The daemon runs the extension's own command for it; `ran` is false when
   * the control is gone or already has that value. The new value arrives as
   * an `extension.control` event, never in this answer.
   */
  runExtensionControl(
    input: { sessionId: string; id: string; value?: string | boolean; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    return this.runForExtension('/extensions/control', input, scope);
  }

  /**
   * Click on a card action: runs
   * the extension's own `command` with `args`, like a composer control. The
   * daemon refuses a command the session's extensions do not register
   * (`COMMAND_UNAVAILABLE`), so it never reaches the model as a prompt, and
   * nothing is added to the transcript.
   */
  runExtensionCommand(
    input: { sessionId: string; command: string; args?: string; clientId?: string },
    scope?: PiClientScope,
  ): Promise<{ ran: boolean }> {
    return this.runForExtension('/extensions/command', input, scope);
  }

  private async runForExtension(path: string, input: object, scope?: PiClientScope): Promise<{ ran: boolean }> {
    // The folder routes a session the server has not written yet (a draft)
    // to the daemon that runs its project.
    const result = await request<{ ran?: unknown }>('POST', path, scope, {
      body: { ...input, directory: scope?.directory || undefined },
    });
    return { ran: result?.ran === true };
  }

  /**
   * Sends one `ctx.ui.custom()` request: keys (`input`), this client's
   * viewport (`viewport`, `claim` makes it drive the size), the host Close
   * button (`close`), a panel picked in a tab stack (`focus`), Show or Hide
   * for an overlay its own `visible()` rule keeps off this screen
   * (`reveal`), or a full-frame refresh after a missed patch (`refresh`). A
   * surface that already closed rejects with
   * `EXTENSION_SURFACE_NOT_OPEN`.
   */
  async sendExtensionSurface(
    action: 'input' | 'viewport' | 'close' | 'focus' | 'reveal' | 'refresh',
    input: {
      sessionId: string;
      directory?: string;
      surfaceId?: string;
      clientId?: string;
      viewport?: PiExtensionSurfaceViewport;
      items?: string[];
      claim?: boolean;
      revealed?: boolean;
    },
    scope?: PiClientScope,
  ): Promise<void> {
    const { sessionId, ...body } = input;
    await request('POST', sessionPath(sessionId, `/extensions/custom/${action}`), scope, {
      body,
      // A refresh only asks for full frames. Keys (and `close`, which is one
      // Esc press) must never be typed twice.
      retry: action === 'refresh',
    });
  }

  /** Update extension editor draft mirror text for a session. */
  async updateExtensionDraft(
    input: { sessionId: string; text: string; revision: number; directory?: string },
    scope?: PiClientScope,
  ): Promise<void> {
    const { sessionId, text, revision, directory } = input;
    await request('POST', sessionPath(sessionId, '/editor-draft'), scope, {
      body: { text, revision, directory: directory || undefined },
      // The daemon ignores a revision it already has.
      retry: true,
    });
  }
}

/** Global, non-directory-scoped service. */
export const piClient = new PiService();
