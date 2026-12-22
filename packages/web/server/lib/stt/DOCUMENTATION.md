# Speech-to-text module

This module owns final-only composer dictation for web, Electron, hosted mobile, and Capacitor clients. Clients capture mono 16 kHz PCM16 and send binary frames over `/api/stt/ws`. The server buffers bounded segments, commits long recordings at silence or a 90 second hard limit, and returns one combined transcript after `Done`. It never emits incremental transcript text.

## Ownership

- `runtime.js` registers the HTTP and WebSocket routes before static fallback routes and shuts sockets, streams, and workers down with the server.
- `protocol.js` defines the version 1 control messages and binary frame header. A binary frame is a four-byte little-endian sequence followed by PCM16LE bytes.
- `stream-manager.js` owns ordering, reconnect attachment, five-minute limits, silence detection, segmentation, final ordering, cancellation, and cleanup. A disconnected recording remains for 30 seconds so the client can reconnect. The client also retains the bounded recording and replays from the server's contiguous acknowledgement.
- `service.js` resolves server-stored provider IDs, model state, downloads, and worker lifecycle.
- `providers/` adapts one complete committed PCM buffer to either the local worker or an OpenAI-compatible `/v1/audio/transcriptions` endpoint.
- `local/` owns the pinned model catalog, atomic per-file downloader, native-addon loader, forked worker, bounded two-engine LRU, and one-at-a-time inference queue. `SttWorkerClient.shutdown()` is terminal (server shutdown via `service.shutdown()`): it rejects in-flight requests, queued `transcribe()` operations reject without forking or sending again, and later `transcribe()`/`request()` calls reject. `shutdownWorker()` is the restartable five-minute idle path: the next request forks a new worker.

## Routes

- `GET /api/stt/status`
- `PUT /api/stt/config`
- `POST /api/stt/models/:modelId/download`
- `POST /api/stt/models/:modelId/update`
- `DELETE /api/stt/models/:modelId`
- `WS /api/stt/ws`

All routes use the existing `/api` authentication middleware. The WebSocket path is in both the URL-token and private-relay allowlists. Shared UI opens it through `openRuntimeWebSocket` with the token returned by that connection's URL-auth mint. A failed older connection cannot clear a newer shared token.

This runtime owns the WebSocket's auth and connection lifetime: the upgrade re-validates the principal (credential store or signing secret) at establishment, so a URL token minted before a revocation or global sign-out is denied at open; the coordinator generation is captured before the auth/origin awaits and passed at track time, so a revocation racing verification reject-closes without trusting the principal and `handleUpgrade` is skipped for inactive entries. After the upgrade the connection is registered with the live-revocation coordinator under the authenticated principal, so a later revocation closes the socket within the documented latency guarantee. The 60-second URL token TTL gates establishment only — it never schedules a connection's death. Resource bounds (50 per principal / 1000 global) reject-close with `close('over-limit')` without evicting unrelated sockets. See `../client-auth/DOCUMENTATION.md`.

Remote URL and API-key values live in `<PiChamber data>/stt/config.json` with owner-only permissions where the platform supports them. Status responses redact API keys. WebSocket start frames carry only a stored provider configuration ID. They never accept a URL or credential.

Local models live under `<PiChamber data>/speech-models`. The catalog pins each model to one Hugging Face repository commit, and each required file to its size and SHA-256, so an upstream re-upload cannot change what a pin downloads. Downloads fetch only the files the recognizer loads from `<base>/<repo>/resolve/<revision>/<file>`, check the advertised size, hash each file while it streams, and stop as soon as a file exceeds its pin. Files go into a staging directory with a version 2 manifest, and the directory is renamed into place only after every file verified; any failure removes the staging directory. A host that sends nothing for 60 seconds fails the download. Nothing is unpacked, so no `tar` or `bzip2` is needed on the server. `PICHAMBER_SPEECH_MODELS_URL` replaces the `https://huggingface.co` base with a mirror that serves the same paths; the pins still apply. It must be an http(s) URL without credentials, query, or fragment; an unusable value is not replaced by the default host: startup warns and each download fails with the same message.

An install counts as installed when its manifest names the model and every required file matches the size it recorded (and its recorded hash, when checksums are verified before first use). Installs are not compared against the catalog for this, so a model installed under an earlier pin keeps working, including version 1 manifests from the `.tar.bz2` archives PiChamber downloaded before. Status reports such an install as `outdated` when its recorded file hashes differ from the current pins. `updateModel` (the update route) downloads the current release into staging while the older install stays in place and usable, and status reports `updating`. Only after every file verified does it move the older directory aside, move the new one in, and remove the older one (moving it back if the second rename fails). A failed update leaves the older install installed and reports its `downloadError`.

Every change to a model's folder (moving a download into place, the update swap, a delete, removing a corrupt install) runs under that model's lock in the service, which also covers the checks that read the folder: dictation's first-use checksum pass and the download route's corrupt check. A check can therefore never see the new files against the old manifest mid-swap and delete a fresh install. The change itself runs through `SttWorkerClient.changeModelFiles`, in the inference queue between transcriptions, so no engine loads from a half-moved folder; it then asks the worker to free any engine loaded for that model, and shuts the worker down if it cannot confirm that. When the service starts, `recoverLocalSttModels` tidies the models folder before anything else reads it: a model whose folder is missing gets back the earlier release an interrupted update moved to `.replaced-<model>-<uuid>`, and leftover staging folders, replaced releases, and the `.downloads` folder of the archive era are removed. Deleting the install and downloading again also installs the current release. Missing, changed-size, or checksum-invalid models are removed before retry. A failed download's message stays in status as `downloadError` until the next attempt or a delete, and Settings lists it under the model cards, named by model. Messages name the host, file, HTTP status, network error code, or pin mismatch; filesystem failures show only their code (`Could not install the model files (EACCES)`), so status never carries server paths, and messages never repeat a URL, so mirror credentials cannot leak. Status also carries each model's `vendor` (the logo Settings draws from the UI's provider logos), `vendorName`, `name`, and `language`; Settings falls back to `description` for servers that predate them. The main server process never imports `sherpa-onnx-node`; only `worker-process.js` does.

## Performance contract

- Show recording UI within 100 ms after microphone permission succeeds.
- Send 250 ms binary chunks, about 32 KB/s.
- Keep audio bounded to five minutes on client and server.
- Keep audio level events outside broad React state. The visualizer coalesces them with `requestAnimationFrame` and writes only `transform` and `opacity`.
- Send one IPC request per committed segment, not one per network chunk.
- Limit local inference to one operation at a time, cache at most two engines, and stop the worker after five idle minutes.
- Measure model load separately from warm transcription. Use `bun run benchmark:stt`; see `scripts/stt/DOCUMENTATION.md`.

Cancellation, socket failure, runtime switching, empty audio, model errors, and provider errors remove buffered audio and do not mutate the composer draft. Only a successful final transcript reaches the editor.
