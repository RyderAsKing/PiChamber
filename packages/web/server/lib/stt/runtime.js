import { serveAuthenticatedWebSocket } from '../security/authenticated-websocket.js';
import { STT_MAX_BINARY_FRAME_BYTES, STT_WS_PATH, parseSttAudioFrame, parseSttControlFrame } from './protocol.js';
import { createSttService } from './service.js';
import { SttStreamManager } from './stream-manager.js';

export function createSttRuntime({ app, server, express, uiAuthController, security, modelsDir, modelsUrl, configFile, liveRevocation }) {
  const service = createSttService({ modelsDir, modelsUrl, configFile });
  const manager = new SttStreamManager({ createTranscriber: (providerConfigId) => service.createTranscriber(providerConfigId) });

  // Runs a service call and answers with its result, or with its error message.
  const answer = (run, { status = 200, failureStatus = 400 } = {}) => async (req, res) => {
    try {
      res.status(status).json(await run(req));
    } catch (error) {
      res.status(failureStatus).json({ error: error.message });
    }
  };
  app.get('/api/stt/status', answer(() => service.getStatus(), { failureStatus: 500 }));
  app.put('/api/stt/config', express.json({ limit: '32kb' }), answer(async (req) => ({ config: await service.updateConfig(req.body ?? {}) })));
  app.post('/api/stt/models/:modelId/download', answer((req) => service.requestModelDownload(req.params.modelId), { status: 202 }));
  app.post('/api/stt/models/:modelId/update', answer((req) => service.updateModel(req.params.modelId), { status: 202 }));
  app.delete('/api/stt/models/:modelId', answer((req) => service.deleteModel(req.params.modelId)));

  const onConnection = (socket) => {
    let recordingId = null;
    let starting = false;
    let closed = false;
    const emit = (message) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(message));
    };
    emit({ version: 1, type: 'hello' });

    socket.on('message', (raw, isBinary) => {
      try {
        if (isBinary) {
          if (!recordingId) throw new Error('Start the STT recording before sending audio');
          const frame = parseSttAudioFrame(raw);
          manager.append(recordingId, frame.sequence, frame.pcm16);
          return;
        }
        const message = parseSttControlFrame(raw);
        if (message.type === 'ping') { emit({ version: 1, type: 'pong' }); return; }
        if (message.type === 'start') {
          if (starting) throw new Error('STT recording is already starting');
          if (recordingId && recordingId !== message.recordingId) throw new Error('Only one recording is allowed per connection');
          recordingId = message.recordingId;
          starting = true;
          void manager.start({ recordingId, providerConfigId: message.providerConfigId, emit }).then(() => {
            starting = false;
            if (closed && recordingId) manager.detach(recordingId, emit);
          }).catch((error) => {
            starting = false;
            emit({ version: 1, type: 'error', recordingId, code: error?.code || 'STT_START_FAILED', message: error?.message || 'Failed to start STT' });
            recordingId = null;
          });
          return;
        }
        if (!recordingId || message.recordingId !== recordingId) throw new Error('Invalid STT recording id');
        if (message.type === 'finish') { manager.finish(recordingId, message.finalSequence); return; }
        if (message.type === 'cancel') { manager.cancel(recordingId); recordingId = null; return; }
        throw new Error('Unknown STT control frame');
      } catch (error) {
        emit({ version: 1, type: 'error', recordingId, code: error?.code || 'BAD_FRAME', message: error?.message || 'Invalid STT frame' });
        if (error?.code === 'RECORDING_LIMIT' && recordingId) { manager.cancel(recordingId); recordingId = null; }
      }
    });
    socket.once('close', () => {
      closed = true;
      if (recordingId) manager.detach(recordingId, emit);
    });
  };

  const endpoint = serveAuthenticatedWebSocket({
    server, path: STT_WS_PATH, maxPayload: STT_MAX_BINARY_FRAME_BYTES, security, uiAuthController, liveRevocation, onConnection,
  });

  return {
    shutdown: async () => {
      manager.shutdown();
      service.shutdown();
      await endpoint.close();
    },
  };
}
