import type { CollectionSlug, Endpoint, PayloadRequest } from 'payload';
import type { ArrayRow, AudioFieldConfig, MetadataSync, StatusResponse, TranscriptSentence, VocalStackFieldData, VocalStackPluginOptions } from '../types.js';
import { type CreateOptions, type Job, type Transcript, type Transcription, VocalStackAPI } from '../api.js';
/** Whether the signed-in user may update this document, by the collection's own `access.update`. */
export declare function canUpdate(req: PayloadRequest, collection: CollectionSlug, id: number | string): Promise<boolean>;
type Patch = ((current: VocalStackFieldData) => VocalStackFieldData) | VocalStackFieldData;
/** One transcribable thing: an upload document, or one row of an array field. */
export type Target = {
    collection: CollectionSlug;
    data: VocalStackFieldData;
    doc: Record<string, unknown>;
    /** The array field, when the target is a row of one. */
    field?: string;
    fileName: string;
    /** The document's id. */
    id: number | string;
    name: string;
    /** Set when the target is a row of an array field. */
    row?: ArrayRow;
    /** Merge into the saved field: a patch, or one made from the field as it is saved now. */
    save: (patch: Patch) => Promise<VocalStackFieldData>;
    url: () => Promise<string | undefined>;
};
export declare function locate(req: PayloadRequest, collection: CollectionSlug, options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], readAs: 'admin' | 'user', 
/** Which document (and row) to act on; by default the request's own (`/:id`, `?field=&row=`). */
at?: {
    field?: string;
    id: number | string;
    row?: string;
}): Promise<Response | Target>;
/** A transcript's sentences, each with its words. */
export declare function toSentences(t: Pick<Transcript, 'segments' | 'sentences'>): TranscriptSentence[];
export declare function apiError(err: unknown): Response;
/**
 * Start a job for the target's file: by link when VocalStack can fetch it, otherwise (or when `asFile`) by
 * sending the bytes. With `options`, the transcription is made with the site's metadata and tags
 * (`metadataSync` is what to save beside it); they never stop the transcription.
 */
export declare function startJob(req: PayloadRequest, api: VocalStackAPI, target: Target, call: Omit<CreateOptions, 'metadata'>, asFile?: boolean, options?: VocalStackPluginOptions): Promise<Transcription & {
    job: Job;
    metadataSync?: MetadataSync;
}>;
/** Sends the file's bytes in place of a link VocalStack could not use; the new job is saved on the target. */
export declare function refileWith(req: PayloadRequest, api: VocalStackAPI, target: Target, collection: CollectionSlug, options?: VocalStackPluginOptions): () => Promise<StatusResponse>;
/**
 * Where a job stands, saving the outcome on the document once it is over: the
 * whole transcript when done, the reason when it failed. With `refile`, a job whose
 * link failed (see REFILE_CODES) is started again from the file's bytes.
 */
export declare function checkJob(api: VocalStackAPI, target: Pick<Target, 'data' | 'save'>, transcriptionId: string, refile?: () => Promise<StatusResponse>, 
/** Read the sentences so far while it runs (for a page following it). */
withPartial?: boolean): Promise<StatusResponse>;
/**
 * POST /:id/vocalstack/transcribe and GET /:id/vocalstack/status. With no query
 * they act on the upload document itself; with `?field=<array>&row=<row id>` on one row.
 */
export declare function transcribeEndpoints(collection: CollectionSlug, options: VocalStackPluginOptions, rowFields: AudioFieldConfig[]): Endpoint[];
export {};
