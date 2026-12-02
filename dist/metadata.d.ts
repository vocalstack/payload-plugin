import type { CollectionSlug, Payload, PayloadRequest } from 'payload';
import type { ArrayRow, AudioFieldConfig, MetadataSync, VocalStackFieldData, VocalStackPluginOptions } from './types.js';
import { type MetadataBody, VocalStackAPI } from './api.js';
/** What a transcription should carry in VocalStack, from its document. */
export type Desired = {
    metadata: MetadataBody;
    tags: string[];
};
/** A transcription's place: the upload document itself, or one row of an array field. */
export type Place = {
    collection: CollectionSlug;
    doc: Record<string, unknown>;
    field?: string;
    id: number | string;
    row?: ArrayRow;
};
/** `<collection>:<id>`, or `<collection>:<id>:<row id>` for an audio row: unique in the site, so in the workspace too. */
export declare const defaultExternalId: (place: Pick<Place, "collection" | "id" | "row">) => string;
/** Names trimmed, one of each however it is cased, in the order given. */
export declare function tagNames(names: unknown): {
    names: string[];
    refused: string[];
};
/** Whether the site asked for anything in VocalStack beyond the transcript (the default `externalId` counts). */
export declare const syncsMetadata: (options: VocalStackPluginOptions) => boolean;
/** The metadata and tags the site wants on this transcription, from its options. */
export declare function desiredFor(options: VocalStackPluginOptions, place: Place, req: PayloadRequest): Promise<Desired | undefined>;
export declare const hashOf: (metadata: MetadataBody) => string;
/** The `metadataFields` the site relies on: made when missing, their label and `public` set as given. */
export declare function ensureFields(api: VocalStackAPI, options: VocalStackPluginOptions): Promise<void>;
/** Forget which workspaces have their fields (tests). */
export declare const forgetFields: () => void;
/**
 * Make a transcription with its metadata. Metadata never stops a transcription: when VocalStack refuses it,
 * the transcription is made without it (and the reason kept, for the next save to try again). An `externalId`
 * still held by the place's earlier transcription (it is being transcribed again) is taken off that one first.
 */
export declare function createWithMetadata<T>(api: VocalStackAPI, desired: Desired | undefined, previous: null | string | undefined, create: (metadata: MetadataBody | undefined, attempt: number) => Promise<T>): Promise<{
    error?: string;
    metadata?: MetadataBody;
    tx: T;
}>;
/**
 * Bring a transcription's metadata and tags in VocalStack up to what its document says. Sends nothing
 * when the last sync already sent the same (unless `force`). Answers the sync to save on the field, or
 * `undefined` when there is nothing to save.
 */
export declare function pushMetadata(api: VocalStackAPI, transcriptionId: string, desired: Desired, before: MetadataSync | null | undefined, opts?: {
    force?: boolean;
    metadata?: {
        error?: string;
        sent?: MetadataBody;
    };
}): Promise<{
    changed: boolean;
    sync: MetadataSync;
}>;
/** Every transcription a document holds: the upload itself, and each audio row. */
export declare function placesOf(collection: CollectionSlug, doc: Record<string, unknown>, isUpload: boolean, rowFields: AudioFieldConfig[]): (Place & {
    data: VocalStackFieldData;
})[];
/** Transcriptions that exist in VocalStack: started or finished (a failed start may have none). */
export declare const syncable: (data: VocalStackFieldData | null | undefined) => boolean;
/** Set on the plugin's own saves, so they do not start a metadata sync. */
export declare const OWN_SAVE = "vocalstackOwnSave";
/** What `syncMetadata` needs to know about the plugin's collections, kept on the Payload config. */
export type Registry = {
    collections: Record<string, {
        isUpload: boolean;
        rowFields: AudioFieldConfig[];
    }>;
    options: VocalStackPluginOptions;
};
export declare const registryOf: (payload: Payload) => Registry | undefined;
