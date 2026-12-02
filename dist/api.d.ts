/**
 * The VocalStack API calls the plugin needs, made through the VocalStack JS SDK
 * (`@vocalstack/js-sdk`). This adapter keeps the plugin's own shapes and one error
 * type, so an engine that is down reads the same everywhere.
 * Contract: https://api.vocalstack.com/v1/openapi.json
 */
import { VocalStack } from '@vocalstack/js-sdk';
/** Lets VocalStack record transcriptions made here as origin `payload`. */
export declare const USER_AGENT = "VocalStack-Payload/0.12.0";
export declare const DEFAULT_API_URL = "https://api.vocalstack.com";
export declare const DEFAULT_DASHBOARD_URL = "https://app.vocalstack.com";
export type JobState = 'cropping' | 'done' | 'failed' | 'fetching' | 'queued' | 'stopped' | 'transcribing';
export type Job = {
    error?: null | string;
    /** Why a failed job failed; `stopped` when its owner stopped it. */
    errorCode?: null | string;
    progress: {
        pct: number;
        phase?: null | string;
        phasePct?: null | number;
        processedS?: number;
        totalS?: null | number;
    };
    state: JobState;
    transcriptionId: string;
};
export type Transcription = {
    id: string;
    job?: Job | null;
    /** VocalStack's metadata, as it stores it (dates normalised, `{}` when none). */
    metadata?: Record<string, unknown>;
    name: string;
    tags?: {
        id: string;
        name: string;
    }[];
};
/** A transcription's metadata as sent: only the keys given change, `null` clears one. */
export type MetadataBody = Record<string, unknown> & {
    custom?: Record<string, unknown>;
};
export type MetadataField = {
    id: string;
    key: string;
    label: string;
    options?: string[];
    position: number;
    public: boolean;
    system: boolean;
    type: string;
};
export type Transcript = {
    lang?: null | string;
    segments: {
        end: number;
        seq: number;
        start: number;
        suppressed?: boolean;
        words?: {
            end: number;
            start: number;
            text: string;
        }[] | null;
    }[];
    sentences: {
        end: number;
        language?: null | string;
        sentenceId: number;
        speaker: number;
        start: number;
        suppressed?: boolean;
        text: string;
    }[];
};
export type SavedSpeaker = {
    cloneId: null | string;
    createdAt: string;
    draft?: boolean;
    error?: null | string;
    id: string;
    name: string;
    progress: number;
    sampleS: number;
    state: string;
};
export type VoiceOption = {
    cloned: boolean;
    default: boolean;
    gender?: null | string;
    id: string;
    name: string;
    quality: number;
    ready?: boolean;
};
/** A transcription's spoken translation in one language, in one cast of voices. */
export type VoiceTrack = {
    /** Seconds each sentence's clip lasts, by sentence id. */
    clipDur?: Record<string, number>;
    clips: number[];
    durationS?: null | number;
    error?: null | string;
    lang: string;
    /** `queued`, `running`, `failed`, `sealed` (the track is ready), or `clips` (sentences only). */
    state: string;
    /** The voice it was asked in by name, if it was. */
    voice?: null | string;
    /** The track's key: `''` for the default voice on older tracks, else its cast (`cast:0=M1;1=F1`). */
    voiceKey: string;
    /** What it is read in: `cloned`, `synthetic`, or `mixed` (some speakers had no usable clone). Null on older tracks. */
    voices?: 'cloned' | 'mixed' | 'synthetic' | null;
    /** Each sentence's words as [start, end] within its clip, by sentence id. */
    wordTimes?: Record<string, [number, number][]>;
};
/** How a reading is voiced: in the speakers' cloned voices where VocalStack has them, or in stock voices. */
export type SpeakAs = {
    cloned: boolean;
};
export type Language = {
    code: string;
    name: string;
    native: string;
    translation: boolean;
    voice: boolean;
};
export type Languages = {
    languages: Language[];
    translation: string[];
    voice: string[];
};
export declare const UNAVAILABLE = "VocalStack is unavailable, try again shortly.";
/** A stored transcription the connected key cannot see: made in another workspace (the workspace was changed), or deleted. */
export declare const NOT_IN_WORKSPACE = "This transcript is not in the connected VocalStack workspace: it was made in another workspace, or deleted in VocalStack. Transcribe the file again to work with it here.";
export type CreateOptions = {
    idempotencyKey: string;
    metadata?: MetadataBody;
    name: string;
    spokenLanguage?: string;
};
export declare class VocalStackAPIError extends Error {
    code: string;
    status: number;
    constructor(status: number, code: string, message: string);
}
export declare class VocalStackAPI {
    #private;
    readonly sdk: VocalStack;
    /** Names the key without holding it: for what is done once per workspace. */
    readonly keyId: string;
    constructor(apiKey: string, baseURL?: string);
    me(): Promise<Record<string, unknown>>;
    transcribeURL(url: string, opts: CreateOptions): Promise<Transcription>;
    transcribeFile(file: Blob, fileName: string, opts: CreateOptions): Promise<Transcription>;
    /** Change a transcription's metadata: only the keys given; `null` clears one. */
    updateMetadata(transcriptionId: string, metadata: MetadataBody): Promise<Transcription>;
    /** Put tags (by name) on a transcription and take others off. Tags it does not have are not an error. */
    tagTranscription(transcriptionId: string, add: string[], remove: string[]): Promise<void>;
    /** The workspace's metadata fields: the eight system ones and its own. */
    metadataFields(): Promise<MetadataField[]>;
    createMetadataField(field: {
        key: string;
        label: string;
        options?: string[];
        public?: boolean;
        type: string;
    }): Promise<MetadataField>;
    updateMetadataField(id: string, patch: {
        label?: string;
        public?: boolean;
    }): Promise<MetadataField>;
    job(transcriptionId: string): Promise<Job>;
    /** Stop a job before it is done. Its job fails with `stopped`; what was transcribed so far stays in VocalStack. */
    stop(transcriptionId: string, reason?: string): Promise<unknown>;
    transcript(transcriptionId: string): Promise<Transcript>;
    /**
     * The translations VocalStack already holds for `lang`, by sentence id. `/translation`
     * answers only the sentences it translates in that call, so stored ones are read here.
     */
    storedTranslations(transcriptionId: string, lang: string): Promise<Record<string, string>>;
    languages(): Promise<Languages>;
    /** Sentences translated into `lang`, by sentence id. Untranslated ones are translated now, which takes a while. */
    translation(transcriptionId: string, lang: string, sentenceIds: number[]): Promise<{
        lang: string;
        translations: Record<string, string>;
    }>;
    /**
     * Read translations aloud, one job per language. `cloned` reads each speaker in their own cloned
     * voice where VocalStack can use one (a clone of that speaker, made with their permission, or the
     * clone of a saved speaker VocalStack recognised as them) and in a stock voice otherwise; `synthetic` reads
     * everyone in stock voices. Each track says which it got (`voices`: cloned, synthetic or mixed).
     * A clone only ever reads words its own speaker said.
     */
    speak(transcriptionId: string, langs: string[], as?: SpeakAs): Promise<VoiceTrack[]>;
    voiceTracks(transcriptionId: string, lang?: string): Promise<VoiceTrack[]>;
    /** An address of the transcription's audio, or of a spoken translation's, that works for an hour or so. */
    audioURL(transcriptionId: string, opts: {
        format?: 'caf' | 'mp3' | 'ogg';
        kind: 'delivery' | 'voice';
        lang?: string;
        voice?: string;
    }): Promise<string>;
    /** A stretch of the transcription's audio as WAV (16 kHz mono), at most 120 s. */
    clip(transcriptionId: string, startS: number, endS: number): Promise<Response>;
    savedSpeaker(id: string): Promise<SavedSpeaker>;
    /** Save a speaker from a recorded sample (30 s or more), cloning their voice. Needs the speaker's permission. */
    createSpeaker(sample: Blob, fileName: string, meta: {
        consent: boolean;
        name: string;
    }, idempotencyKey: string): Promise<SavedSpeaker>;
    /**
     * Save a speaker from stretches of a transcription (5–60 s in all), cloning their voice.
     * `draft` makes a trial to hear first; keep it with `keepSpeaker`, or delete it. Saved speakers
     * are the ones VocalStack looks for first when it works out who speaks in a new transcription.
     */
    speakerFromAppearance(opts: {
        draft: boolean;
        name: string;
        spans: {
            end: number;
            start: number;
        }[];
        speaker: number;
        transcriptionId: string;
    }, idempotencyKey: string): Promise<SavedSpeaker>;
    /** Keep a trial speaker, as `name`, with the speaker's permission. */
    keepSpeaker(id: string, name: string): Promise<SavedSpeaker>;
    deleteSpeaker(id: string): Promise<void>;
    /** The saved speaker's cloned voice speaking a few seconds of `lang`, Ogg/Opus or CAF. 202 while it is being made. */
    speakerVoicePreview(id: string, lang?: string, format?: 'caf' | 'ogg'): Promise<Response>;
    availableVoices(lang: string, transcriptionId?: string): Promise<{
        lang: string;
        voices: VoiceOption[];
    }>;
}
/** A short label for the connected account, from whatever `/v1/me` carries. */
export declare function accountLabel(me: Record<string, unknown>): string | undefined;
