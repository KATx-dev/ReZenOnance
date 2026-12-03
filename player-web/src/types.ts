/** Shared domain types for the ReZenOnance Waveform player. */
export type View =
  | { kind: 'home' }
  | { kind: 'search' }
  | { kind: 'library' }
  | { kind: 'liked' }
  | { kind: 'playlist'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'artist'; id: string }
  | { kind: 'yt-collection'; id: string; params?: string }
  | { kind: 'yt-artist'; id: string; params?: string };

export interface LyricLine {
  /** Start time in seconds. */
  t: number;
  text: string;
  /** Optional word/syllable timings from YouLy+ (karaoke mode). */
  words?: LyricWord[];
}

export interface LyricWord {
  /** Start time in seconds. */
  t: number;
  /** Duration in seconds. */
  d?: number;
  text: string;
}

export interface Track {
  id: string;
  title: string;
  artistId: string;
  artist: string;
  albumId: string;
  album: string;
  /** Duration in seconds. */
  duration: number;
  year: number;
  genre: string;
  plays: string;
  /** Cover art hues — also serves as ambient stage gradient. */
  hue: number;
  hue2: number;
  artworkURL?: string;
  format?: string;
  audioQuality?: string;
  audioModes?: string[];
  atmos?: boolean;
  provider?: string;
  lyrics: LyricLine[];
}

export interface Album {
  id: string;
  title: string;
  artistId: string;
  artist: string;
  year: number;
  genre: string;
  blurb: string;
  hue: number;
  hue2: number;
  artworkURL?: string;
  trackIds: string[];
}

export interface Artist {
  id: string;
  name: string;
  hue: number;
  hue2: number;
  artworkURL?: string;
  bio: string;
  albumIds: string[];
}

export interface Playlist {
  id: string;
  name: string;
  description: string;
  trackIds: string[];
  hue: number;
  hue2: number;
  /** True for playlists created in the UI. */
  created?: boolean;
}

export interface YouTubeCollectionItem {
  browseId: string;
  params?: string;
  title: string;
  subtitle?: string;
  thumbnail?: string;
  kind: 'album' | 'playlist' | 'artist' | 'video';
}

export interface YouTubeShelf {
  title: string;
  subtitle?: string;
  tracks: Track[];
  collections: YouTubeCollectionItem[];
}

export interface YouTubeHeader {
  title: string;
  subtitle?: string;
  description?: string;
  thumbnail?: string;
  kind: string;
}

export interface YouTubePage {
  header: YouTubeHeader | null;
  tracks: Track[];
  shelves: YouTubeShelf[];
}

export interface YouTubeSearchResults {
  tracks: Track[];
  albums: YouTubeCollectionItem[];
  artists: YouTubeCollectionItem[];
  playlists: YouTubeCollectionItem[];
}

export type RepeatMode = 'off' | 'all' | 'one';

export type ThemeId = 'aurora' | 'sunset' | 'noir' | 'mono';

export type PanelTab = 'queue' | 'lyrics' | 'eq' | 'visuals';

export type LyricsProviderChoice = 'auto' | 'youlyplus' | 'lrclib';

export type FullscreenMode = 'closed' | 'player' | 'lyrics';

export type ProviderRoute =
  | ''
  | '/p/qobuz'
  | '/p/tidal'
  | '/p/arcod'
  | '/p/monochrome'
  | '/p/ytmusic';

export type QualityTier = 'LOSSLESS' | 'DOLBY_ATMOS' | 'HIGH' | 'LOW';
