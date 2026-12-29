import type { TrackEventOpts } from "./src/lib/track";

declare global {
    interface Window {
        noomers?: {
            q?: ArrayLike<unknown>[];
            track: (name: string, opts?: TrackEventOpts) => void;
            siteId?: string;
        };
    }
}

export {};
