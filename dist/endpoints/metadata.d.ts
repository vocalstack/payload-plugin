import type { CollectionAfterChangeHook, CollectionSlug, Endpoint, Payload } from 'payload';
import type { AudioFieldConfig, MetadataSyncResult, VocalStackPluginOptions } from '../types.js';
/** Documents one sync call takes; a long selection is sent in batches. */
export declare const SYNC_BATCH = 25;
/**
 * A document saved with transcriptions on it: their metadata and tags are brought up to date in
 * VocalStack after the response (nothing is sent when nothing changed). The plugin's own saves are skipped.
 */
export declare const metadataAfterChange: (options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], isUpload: boolean) => CollectionAfterChangeHook;
/**
 * Push metadata and tags for every transcribed document, for sites that transcribed before mapping them
 * (or changed the mapping). Run it from a script (`getPayload`) or a job. `force` sends everything again,
 * even what the last sync already sent.
 */
export declare function syncMetadata(payload: Payload, opts?: {
    collections?: CollectionSlug[];
    force?: boolean;
    onProgress?: (result: MetadataSyncResult, collection: CollectionSlug) => void;
}): Promise<MetadataSyncResult>;
/**
 * POST /api/<collection>/vocalstack/sync-metadata { ids, force? }: pushes the metadata and tags of
 * those documents' transcriptions, at most SYNC_BATCH documents per call.
 */
export declare function metadataEndpoints(collection: CollectionSlug, options: VocalStackPluginOptions, rowFields: AudioFieldConfig[], isUpload: boolean): Endpoint[];
