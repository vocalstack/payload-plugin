import { randomUUID } from 'node:crypto';
import { DEFAULT_API_URL, NOT_IN_WORKSPACE, VocalStackAPI, VocalStackAPIError } from '../api.js';
import { fetchFile, isPublicURL, resolveFileURL } from '../fileSource.js';
import { createWithMetadata, desiredFor, ensureFields, OWN_SAVE, pushMetadata } from '../metadata.js';
import { attachWords, transcriptText } from '../text.js';
import { resolveAPIKey } from '../settings.js';
const json = (body, status = 200) => Response.json(body, { status });
/**
 * Saves to one document, one at a time. Payload writes array fields by deleting and
 * re-inserting every row (of every array), so two overlapping saves collide in the database.
 */
const queues = new Map();
function serially(key, run) {
    const next = (queues.get(key) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => queues.get(key) === settled && queues.delete(key));
    return next;
}
/** Finished jobs being saved, so that every "done" signal for one job shares a single save. */
const finishing = new Map();
/** Jobs whose link failed, being started again from the bytes: one new job per failed one. */
const refiling = new Map();
/** Whether the signed-in user may update this document, by the collection's own `access.update`. */
export async function canUpdate(req, collection, id) {
    if (!req.user)
        return false;
    const access = req.payload.collections[collection]?.config.access.update;
    if (!access)
        return true;
    const result = await access({ id, req });
    if (typeof result !== 'object')
        return Boolean(result);
    const { totalDocs } = await req.payload.count({ collection, overrideAccess: true, req, where: { and: [{ id: { equals: id } }, result] } });
    return totalDocs > 0;
}
const merge = (current, patch) => ({
    ...current,
    ...(typeof patch === 'function' ? patch(current ?? {}) : patch),
});
export async function locate(req, collection, options, rowFields, readAs, 
/** Which document (and row) to act on; by default the request's own (`/:id`, `?field=&row=`). */
at) {
    const id = at?.id ?? req.routeParams?.id;
    const find = (overrideAccess) => req.payload.findByID({ id, collection, depth: 0, overrideAccess, req, user: req.user }).catch(() => null);
    const doc = await find(readAs === 'admin');
    if (!doc)
        return json({ error: 'Not found.' }, 404);
    const field = at ? at.field : req.searchParams.get('field');
    if (!field) {
        const upload = doc;
        if (!req.payload.collections[collection]?.config.upload)
            return json({ error: 'Not an upload collection.' }, 400);
        if (!upload.mimeType?.startsWith('audio/'))
            return json({ error: 'Only audio files can be transcribed.' }, 400);
        return {
            collection,
            data: upload.vocalstack ?? {},
            doc,
            fileName: upload.filename ?? 'audio',
            id,
            name: upload.filename ?? `${collection} ${id}`,
            save: (patch) => serially(`${collection}:${id}`, async () => {
                const fresh = (typeof patch === 'function' ? (await find(true)) : null) ?? upload;
                const vocalstack = merge(fresh.vocalstack, patch);
                await req.payload.update({ id, collection, context: { [OWN_SAVE]: true }, data: { vocalstack }, depth: 0, overrideAccess: true, req });
                return vocalstack;
            }),
            url: () => resolveFileURL(req, collection, upload, options),
        };
    }
    const config = rowFields.find((f) => f.field === field);
    if (!config)
        return json({ error: `${field} is not a VocalStack audio field.` }, 400);
    const rowId = at ? at.row : req.searchParams.get('row');
    const row = (doc[field] ?? []).find((r) => r.id === rowId);
    if (!row)
        return json({ error: 'Save the document first, then transcribe.' }, 404);
    const base = req.payload.config.serverURL || req.origin;
    return {
        collection,
        data: row.vocalstack ?? {},
        doc,
        field,
        fileName: 'audio',
        id,
        name: config.name?.({ doc, row }) ?? (typeof doc.title === 'string' && doc.title ? doc.title : `${collection} ${id}`),
        row,
        save: (patch) => serially(`${collection}:${id}`, async () => {
            // Re-read so edits saved to other rows meanwhile are kept; arrays are written whole.
            const fresh = (await find(true)) ?? doc;
            let saved;
            const rows = (fresh[field] ?? []).map((r) => {
                if (r.id !== rowId)
                    return r;
                saved = merge(r.vocalstack, patch);
                return { ...r, vocalstack: saved };
            });
            if (!saved)
                throw new Error('That row was removed.');
            await req.payload.update({ id, collection, context: { [OWN_SAVE]: true }, data: { [field]: rows }, depth: 0, overrideAccess: true, req });
            return saved;
        }),
        url: async () => {
            const url = await config.audioURL({ doc, req, row });
            return url ? new URL(url, base).toString() : undefined;
        },
    };
}
/** A transcript's sentences, each with its words. */
export function toSentences(t) {
    const sentences = t.sentences
        .filter((s) => !s.suppressed && s.text.trim())
        .map(({ end, sentenceId, speaker, start, text }) => ({ id: sentenceId, end, speaker, start, text: text.trim() }));
    return attachWords(sentences, (t.segments ?? []).filter((g) => !g.suppressed).flatMap((g) => g.words ?? []));
}
export function apiError(err) {
    if (err instanceof VocalStackAPIError) {
        const status = err.status === 401 ? 409 : err.status >= 500 ? 502 : err.status;
        const code = err.status === 401 ? 'not_connected' : err.code;
        const message = err.status === 401 ? 'The VocalStack API key was refused. Reconnect VocalStack.' : err.message;
        return json({ code, error: message }, status);
    }
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
}
/**
 * Link failures that sending the bytes can get past: the file's server refused
 * VocalStack (signed for one viewer, IP address or region), answered with nothing,
 * or could not be reached or found from VocalStack. Payload may still read the file.
 */
const REFILE_CODES = new Set(['link_empty', 'link_not_found', 'link_refused', 'link_unreachable']);
/**
 * Start a job for the target's file: by link when VocalStack can fetch it, otherwise (or when `asFile`) by
 * sending the bytes. With `options`, the transcription is made with the site's metadata and tags
 * (`metadataSync` is what to save beside it); they never stop the transcription.
 */
export async function startJob(req, api, target, call, asFile = false, options) {
    const url = await target.url();
    if (!url)
        throw new Error('There is no audio file here.');
    const warn = (err) => void req.payload.logger.warn({ err, msg: `VocalStack: metadata for ${target.collection} ${target.id}` });
    const desired = options ? await desiredFor(options, target, req).catch((err) => void warn(err)) : undefined;
    if (desired && options)
        await ensureFields(api, options).catch(warn);
    const byLink = !asFile && isPublicURL(url);
    let file;
    const make = async (metadata, attempt) => {
        const opts = { ...call, idempotencyKey: attempt ? `${call.idempotencyKey}:${attempt}` : call.idempotencyKey, metadata };
        if (byLink)
            return api.transcribeURL(url, opts);
        file ??= await fetchFile(req, url);
        return api.transcribeFile(file, decodeURIComponent(new URL(url).pathname.split('/').pop() || target.fileName), opts);
    };
    const made = await createWithMetadata(api, desired ?? undefined, target.data.transcriptionId, make);
    const tx = made.tx;
    if (!tx.job)
        throw new Error('VocalStack did not start a job for this file.');
    if (!desired)
        return tx;
    if (made.error)
        warn(new Error(made.error));
    const metadataSync = await pushMetadata(api, tx.id, desired, undefined, { metadata: { error: made.error, sent: made.metadata } }).then((r) => r.sync, (err) => ({ at: new Date().toISOString(), error: err instanceof Error ? err.message : String(err), hash: null, tags: [], transcriptionId: tx.id }));
    return { ...tx, metadataSync };
}
/** Sends the file's bytes in place of a link VocalStack could not use; the new job is saved on the target. */
export function refileWith(req, api, target, collection, options) {
    return async () => {
        const call = { idempotencyKey: `payload:${collection}:${target.id}:${randomUUID()}`, name: target.name, spokenLanguage: options?.spokenLanguage };
        const tx = await startJob(req, api, target, call, true, options);
        const vocalstack = await target.save({ error: null, status: 'processing', transcriptionId: tx.id, ...(tx.metadataSync ? { metadataSync: tx.metadataSync } : {}) });
        return { phase: tx.job.state, progress: 0, status: 'processing', vocalstack };
    };
}
/**
 * Where a job stands, saving the outcome on the document once it is over: the
 * whole transcript when done, the reason when it failed. With `refile`, a job whose
 * link failed (see REFILE_CODES) is started again from the file's bytes.
 */
export async function checkJob(api, target, transcriptionId, refile, 
/** Read the sentences so far while it runs (for a page following it). */
withPartial = true) {
    let job;
    try {
        job = await api.job(transcriptionId);
    }
    catch (err) {
        if (!(err instanceof VocalStackAPIError && err.message === NOT_IN_WORKSPACE))
            throw err;
        // The job is not this key's to see (the workspace was changed while it ran, or it was deleted):
        // it would otherwise stay "processing" for ever. An earlier transcript stays; the file can be transcribed again.
        return { error: NOT_IN_WORKSPACE, status: 'failed', vocalstack: await target.save({ error: NOT_IN_WORKSPACE, status: 'failed' }) };
    }
    if (job.state === 'stopped' || (job.state === 'failed' && job.errorCode === 'stopped'))
        return restore(target);
    if (job.state === 'failed' && refile && job.errorCode && REFILE_CODES.has(job.errorCode)) {
        let again = refiling.get(transcriptionId);
        if (!again) {
            again = refile();
            refiling.set(transcriptionId, again);
            void again.catch(() => undefined).then(() => setTimeout(() => refiling.delete(transcriptionId), 60_000));
        }
        // Reading or sending the file failed too: report the link's reason, as before.
        const started = await again.catch(() => undefined);
        if (started)
            return started;
    }
    if (job.state === 'failed' || job.state === 'cropping') {
        const error = job.state === 'cropping' ? 'VocalStack is waiting for a crop window; open the transcription in VocalStack.' : (job.error ?? 'The transcription failed.');
        return { error, status: 'failed', vocalstack: await target.save({ error, status: 'failed' }) };
    }
    if (job.state !== 'done') {
        const progress = job.state === 'fetching' ? (job.progress.phasePct ?? 0) : job.progress.pct;
        if (job.state !== 'transcribing' || !withPartial)
            return { phase: job.progress.phase ?? job.state, progress, status: 'processing' };
        // Sentences are readable while the job runs; send what is there so far.
        const partial = await api.transcript(transcriptionId).then(toSentences, () => undefined);
        return { audio: { processedS: job.progress.processedS ?? 0, totalS: job.progress.totalS ?? undefined }, partial, phase: 'transcribing', progress, status: 'processing' };
    }
    let saving = finishing.get(transcriptionId);
    if (!saving) {
        saving = saveTranscript(api, target, transcriptionId);
        finishing.set(transcriptionId, saving);
        void saving.catch(() => undefined).then(() => finishing.delete(transcriptionId));
    }
    return saving;
}
/**
 * A stopped job leaves the field as it was before Transcribe: the earlier transcript, if
 * there was one (a new job only replaces it once done), or none. The job's partial
 * transcript stays in VocalStack.
 */
async function restore(target) {
    const status = target.data.transcript ? 'done' : 'idle';
    return { status, stopped: true, vocalstack: await target.save({ error: null, status }) };
}
async function saveTranscript(api, target, transcriptionId) {
    const transcript = await api.transcript(transcriptionId);
    const sentences = toSentences(transcript);
    const vocalstack = await target.save({
        error: null,
        language: transcript.lang ?? transcript.sentences.find((s) => s.language)?.language ?? null,
        sentences,
        // A new transcript: translations and readings of the old one no longer match it.
        speech: null,
        status: 'done',
        transcribedAt: new Date().toISOString(),
        transcript: transcriptText(sentences),
        translations: null,
    });
    return { progress: 100, status: 'done', vocalstack };
}
/**
 * POST /:id/vocalstack/transcribe and GET /:id/vocalstack/status. With no query
 * they act on the upload document itself; with `?field=<array>&row=<row id>` on one row.
 */
export function transcribeEndpoints(collection, options, rowFields) {
    const apiURL = options.apiURL ?? DEFAULT_API_URL;
    return [
        {
            method: 'post',
            path: '/:id/vocalstack/transcribe',
            handler: async (req) => {
                const id = req.routeParams?.id;
                if (!(await canUpdate(req, collection, id)))
                    return json({ error: 'You may not transcribe this file.' }, 403);
                if (options.access && !(await options.access({ req })))
                    return json({ error: 'You may not transcribe this file.' }, 403);
                const apiKey = await resolveAPIKey(req, options);
                if (!apiKey)
                    return json({ code: 'not_connected', error: 'Connect VocalStack first.' }, 409);
                const target = await locate(req, collection, options, rowFields, 'admin');
                if (target instanceof Response)
                    return target;
                if (target.data.status === 'processing')
                    return json({ status: 'processing', vocalstack: target.data });
                if (!(await target.url()))
                    return json({ error: 'There is no audio file here.' }, 400);
                const api = new VocalStackAPI(apiKey, apiURL);
                const call = { idempotencyKey: `payload:${collection}:${id}:${randomUUID()}`, name: target.name, spokenLanguage: options.spokenLanguage };
                try {
                    const tx = await startJob(req, api, target, call, false, options);
                    const vocalstack = await target.save({ error: null, recordingId: null, status: 'processing', transcriptionId: tx.id, ...(tx.metadataSync ? { metadataSync: tx.metadataSync } : {}) });
                    return json({ phase: tx.job.state, progress: 0, status: 'processing', vocalstack }, 202);
                }
                catch (err) {
                    return apiError(err);
                }
            },
        },
        {
            method: 'get',
            path: '/:id/vocalstack/status',
            handler: async (req) => {
                if (!req.user)
                    return json({ error: 'Sign in first.' }, 401);
                // Read through access control: only someone who can see the document sees its status.
                const target = await locate(req, collection, options, rowFields, 'user');
                if (target instanceof Response)
                    return target;
                const field = target.data;
                if (field.status !== 'processing' || !field.transcriptionId)
                    return json({ status: field.status ?? 'idle', vocalstack: field });
                const apiKey = await resolveAPIKey(req, options);
                if (!apiKey)
                    return json({ code: 'not_connected', error: 'Connect VocalStack first.' }, 409);
                try {
                    const api = new VocalStackAPI(apiKey, apiURL);
                    return json(await checkJob(api, target, field.transcriptionId, refileWith(req, api, target, collection, options)));
                }
                catch (err) {
                    return apiError(err);
                }
            },
        },
        {
            method: 'post',
            path: '/:id/vocalstack/stop',
            handler: async (req) => {
                const id = req.routeParams?.id;
                if (!(await canUpdate(req, collection, id)))
                    return json({ error: 'You may not stop this transcription.' }, 403);
                if (options.access && !(await options.access({ req })))
                    return json({ error: 'You may not stop this transcription.' }, 403);
                const apiKey = await resolveAPIKey(req, options);
                if (!apiKey)
                    return json({ code: 'not_connected', error: 'Connect VocalStack first.' }, 409);
                const target = await locate(req, collection, options, rowFields, 'admin');
                if (target instanceof Response)
                    return target;
                const { transcriptionId, status } = target.data;
                if (status !== 'processing' || !transcriptionId)
                    return json({ status: status ?? 'idle', vocalstack: target.data });
                const api = new VocalStackAPI(apiKey, apiURL);
                try {
                    await api.stop(transcriptionId, 'Stopped from Payload');
                    return json(await restore(target));
                }
                catch (err) {
                    // Too late to stop: the job ended meanwhile, so take its outcome instead.
                    if (err instanceof VocalStackAPIError && err.status === 409)
                        return json(await checkJob(api, target, transcriptionId, refileWith(req, api, target, collection, options)).catch(() => restore(target)));
                    return apiError(err);
                }
            },
        },
    ];
}
