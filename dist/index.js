import { bulkEndpoints } from './endpoints/bulk.js';
import { connectionEndpoints } from './endpoints/connection.js';
import { metadataAfterChange, metadataEndpoints } from './endpoints/metadata.js';
import { refreshAfterRead, speechEndpoints } from './endpoints/speech.js';
import { streamEndpoint } from './endpoints/stream.js';
import { transcribeEndpoints } from './endpoints/transcribe.js';
import { versionEndpoint } from './endpoints/version.js';
import { lookupEndpoints, speakerEndpoints } from './endpoints/voices.js';
import { readingsCollection, readingsSlug } from './readings.js';
import { settingsGlobal } from './settings.js';
export { spokenSentences, timedTokens, transcriptText } from './text.js';
export { migrateSpeakerFields, speakerData } from './endpoints/voices.js';
export { syncMetadata } from './endpoints/metadata.js';
export { VERSION } from './version.js';
const isAudioDoc = (data) => typeof data?.mimeType === 'string' && data.mimeType.startsWith('audio/');
/** An upload collection that can hold audio: `audio/*`, a wildcard, or no restriction at all. */
function acceptsAudio(collection) {
    if (!collection.upload)
        return false;
    const mimeTypes = collection.upload === true ? undefined : collection.upload.mimeTypes;
    return !mimeTypes?.length || mimeTypes.some((m) => m.startsWith('audio') || m === '*' || m === '*/*');
}
const hidden = { admin: { hidden: true, readOnly: true } };
/** The Transcribe button and the `vocalstack` group, for an upload document or for each row of an array. */
function transcriptionFields(enabled, options, target) {
    return [
        ...(enabled
            ? [
                {
                    name: 'vocalstackTranscribe',
                    type: 'ui',
                    admin: {
                        components: {
                            Field: {
                                clientProps: { field: target.field, oneClickConnect: Boolean(options.oneClickConnect) },
                                path: '@vocalstack/payload/client#TranscribeButton',
                            },
                        },
                        condition: target.condition,
                        ...(target.sidebar ? { position: 'sidebar' } : {}),
                    },
                },
            ]
            : []),
        {
            name: 'vocalstack',
            type: 'group',
            label: 'Transcript',
            admin: { condition: target.condition },
            fields: [
                {
                    name: 'transcript',
                    type: 'textarea',
                    label: false,
                    admin: { components: { Field: '@vocalstack/payload/client#TranscriptField' } },
                },
                {
                    name: 'status',
                    type: 'select',
                    defaultValue: 'idle',
                    options: ['idle', 'processing', 'done', 'failed'],
                    ...hidden,
                },
                { name: 'error', type: 'text', ...hidden },
                { name: 'language', type: 'text', ...hidden },
                { name: 'recordingId', type: 'text', ...hidden },
                { name: 'transcriptionId', type: 'text', ...hidden },
                { name: 'transcribedAt', type: 'date', ...hidden },
                // [{ start, end, speaker, text }] in seconds, for captions or a synced player.
                { name: 'sentences', type: 'json', ...hidden },
                // { [lang]: { translatedAt, sentences } }: the sentences above, translated.
                { name: 'translations', type: 'json', ...hidden },
                // { [lang]: { voice, state, …, sentences } }: translations read aloud, in the reading's timing.
                { name: 'speech', type: 'json', ...hidden },
                // Readings in speakers' cloned voices, or in stock ones (set from the translations panel).
                { name: 'voices', type: 'select', defaultValue: 'synthetic', options: ['synthetic', 'cloned'], ...hidden },
                // { transcriptionId, hash, tags, at, error }: the metadata and tags last sent to VocalStack.
                { name: 'metadataSync', type: 'json', ...hidden },
                ...(enabled
                    ? [
                        {
                            name: 'vocalstackSpeech',
                            type: 'ui',
                            admin: {
                                components: { Field: { clientProps: { field: target.field }, path: '@vocalstack/payload/client#SpeechField' } },
                                condition: (_, siblingData) => siblingData?.status === 'done',
                            },
                        },
                    ]
                    : []),
            ],
        },
    ];
}
/** A person saved as a VocalStack speaker: the panel, and what VocalStack says about the speaker and their cloned voice. */
function speakerFields(enabled) {
    return [
        ...(enabled
            ? [
                {
                    name: 'vocalstackSpeakerPanel',
                    type: 'ui',
                    admin: { components: { Field: '@vocalstack/payload/client#SpeakerField' }, position: 'sidebar' },
                },
            ]
            : []),
        {
            name: 'vocalstackSpeaker',
            type: 'group',
            label: 'Speaker',
            admin: { hidden: true },
            fields: [
                { name: 'speakerId', type: 'text', ...hidden },
                { name: 'cloneId', type: 'text', ...hidden },
                { name: 'state', type: 'select', defaultValue: 'none', options: ['none', 'training', 'ready', 'failed'], ...hidden },
                { name: 'progress', type: 'number', ...hidden },
                { name: 'error', type: 'text', ...hidden },
                { name: 'sampleS', type: 'number', ...hidden },
                { name: 'consentAt', type: 'date', ...hidden },
                { name: 'createdAt', type: 'date', ...hidden },
            ],
        },
        {
            name: 'vocalstackVoice',
            type: 'group',
            label: 'Voice (0.5)',
            admin: { hidden: true },
            fields: [
                { name: 'voiceId', type: 'text', ...hidden },
                { name: 'state', type: 'select', defaultValue: 'none', options: ['none', 'training', 'ready', 'failed'], ...hidden },
                { name: 'progress', type: 'number', ...hidden },
                { name: 'error', type: 'text', ...hidden },
                { name: 'sampleS', type: 'number', ...hidden },
                { name: 'consentAt', type: 'date', ...hidden },
                { name: 'createdAt', type: 'date', ...hidden },
            ],
        },
    ];
}
/** Readings still being made when a document is read: brought up to date after the response, for whoever reads next. */
const readingsAfterRead = (options, rowFields, isUpload) => ({ collection, doc, req }) => {
    if (!doc?.id)
        return doc;
    if (isUpload)
        refreshAfterRead(req.payload, collection.slug, options, rowFields, doc.id, doc.vocalstack);
    for (const { field } of rowFields) {
        for (const row of doc[field] ?? []) {
            if (row?.id && row.vocalstack && typeof row.vocalstack === 'object')
                refreshAfterRead(req.payload, collection.slug, options, rowFields, doc.id, row.vocalstack, { field, row: row.id });
        }
    }
    return doc;
};
/** Add fields to the named array, looking through unnamed containers (rows, collapsibles, unnamed tabs). */
function addToArray(fields, name, extra) {
    let found = false;
    const visit = (list) => list.map((f) => {
        if (found)
            return f;
        if (f.type === 'array' && f.name === name) {
            found = true;
            return { ...f, fields: [...f.fields, ...extra] };
        }
        if ((f.type === 'row' || f.type === 'collapsible') && !('name' in f && f.name))
            return { ...f, fields: visit(f.fields) };
        if (f.type === 'tabs')
            return { ...f, tabs: f.tabs.map((t) => ('name' in t && t.name ? t : { ...t, fields: visit(t.fields) })) };
        return f;
    });
    return { fields: visit(fields), found };
}
export const vocalstackPlugin = (options = {}) => (config) => {
    const enabled = options.enabled !== false;
    const collections = config.collections ?? [];
    const readings = readingsSlug(options);
    const uploads = new Set(options.collections ?? collections.filter((c) => c.slug !== readings && acceptsAudio(c)).map((c) => c.slug));
    const audioFields = options.audioFields ?? [];
    const speakers = options.speakers ?? options.voices ?? [];
    for (const v of speakers) {
        if (!collections.some((c) => c.slug === v.collection))
            throw new Error(`vocalstackPlugin: no collection "${v.collection}" for speakers`);
    }
    const updateCheck = enabled && options.updateCheck !== false;
    const registry = { collections: {}, options };
    return {
        ...config,
        admin: updateCheck
            ? {
                ...config.admin,
                components: {
                    ...config.admin?.components,
                    afterNavLinks: [...(config.admin?.components?.afterNavLinks ?? []), '@vocalstack/payload/client#UpdateNotice'],
                },
            }
            : config.admin,
        collections: [...collections, ...(readings && !collections.some((c) => c.slug === readings) ? [(options.readings && options.readings.overrides ? options.readings.overrides : (c) => c)(readingsCollection(readings))] : [])].map((original) => {
            const speaker = speakers.find((v) => v.collection === original.slug);
            const collection = speaker
                ? {
                    ...original,
                    endpoints: enabled ? [...(original.endpoints || []), ...speakerEndpoints(speaker, options)] : original.endpoints,
                    fields: [...original.fields, ...speakerFields(enabled)],
                }
                : original;
            const rowFields = audioFields.filter((f) => f.collection === collection.slug);
            const isUpload = uploads.has(collection.slug);
            if (!isUpload && !rowFields.length)
                return collection;
            registry.collections[collection.slug] = { isUpload, rowFields };
            let fields = isUpload ? [...collection.fields, ...transcriptionFields(enabled, options, { condition: isAudioDoc, sidebar: true })] : collection.fields;
            for (const row of rowFields) {
                const condition = (_, siblingData) => (row.condition ? row.condition(siblingData) : true);
                const result = addToArray(fields, row.field, transcriptionFields(enabled, options, { condition, field: row.field, sidebar: false }));
                if (!result.found)
                    throw new Error(`vocalstackPlugin: no array field "${row.field}" in collection "${collection.slug}"`);
                fields = result.fields;
            }
            return {
                ...collection,
                endpoints: enabled
                    ? [
                        ...(collection.endpoints || []),
                        ...transcribeEndpoints(collection.slug, options, rowFields),
                        ...bulkEndpoints(collection.slug, options, rowFields, isUpload),
                        streamEndpoint(collection.slug, options, rowFields),
                        ...speechEndpoints(collection.slug, options, rowFields),
                        ...metadataEndpoints(collection.slug, options, rowFields, isUpload),
                    ]
                    : collection.endpoints,
                admin: enabled && options.bulkTranscribe !== false
                    ? {
                        ...collection.admin,
                        components: {
                            ...collection.admin?.components,
                            beforeListTable: [
                                ...(collection.admin?.components?.beforeListTable ?? []),
                                { clientProps: { collection: collection.slug }, path: '@vocalstack/payload/client#TranscribeSelected' },
                            ],
                        },
                    }
                    : collection.admin,
                fields,
                hooks: enabled
                    ? {
                        ...collection.hooks,
                        afterChange: [...(collection.hooks?.afterChange ?? []), metadataAfterChange(options, rowFields, isUpload)],
                        afterRead: [...(collection.hooks?.afterRead ?? []), readingsAfterRead(options, rowFields, isUpload)],
                    }
                    : collection.hooks,
            };
        }),
        custom: enabled ? { ...config.custom, vocalstack: registry } : config.custom,
        endpoints: enabled ? [...(config.endpoints ?? []), ...connectionEndpoints(options), ...lookupEndpoints(options), versionEndpoint(options)] : config.endpoints,
        globals: [...(config.globals ?? []), settingsGlobal(options)],
    };
};
