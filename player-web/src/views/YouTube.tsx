import { useEffect, useState, type CSSProperties } from 'react';
import { huePairFromSeed } from '../data';
import { usePlayer } from '../store';
import type { YouTubeCollectionItem, YouTubePage, YouTubeSearchResults, YouTubeShelf } from '../types';
import { Section } from '../components/Cards';
import { Cover } from '../components/Cover';
import { Icon } from '../components/Icon';
import { TrackTable } from '../components/TrackTable';
import { shuffled } from '../utils';

export function YouTubeCollectionCard({ item }: { item: YouTubeCollectionItem }) {
  const { navigate } = usePlayer();
  const [hue, hue2] = huePairFromSeed(item.title);
  const open = () => {
    if (item.kind === 'artist') {
      navigate({ kind: 'yt-artist', id: item.browseId, params: item.params });
      return;
    }
    navigate({ kind: 'yt-collection', id: item.browseId, params: item.params });
  };

  return (
    <article className="card">
      <div className={`card__art ${item.kind === 'artist' ? 'card__art--round' : ''}`.trim()}>
        <Cover
          hue={hue}
          hue2={hue2}
          artworkURL={item.thumbnail}
          label={item.title}
          size="fill"
          round={item.kind === 'artist'}
        />
        <button className="card__play" onClick={open} aria-label={`Open ${item.title}`}>
          <Icon name="youtube" size={18} />
        </button>
      </div>
      <button className="card__title" onClick={open}>
        {item.title}
      </button>
      <p className="card__meta">{item.subtitle ?? (item.kind === 'album' ? 'Album' : item.kind === 'artist' ? 'Artist' : 'Playlist')}</p>
    </article>
  );
}

export function YouTubeShelfSection({ shelf }: { shelf: YouTubeShelf }) {
  const { playYouTube } = usePlayer();
  if (shelf.tracks.length === 0 && shelf.collections.length === 0) return null;
  const ids = shelf.tracks.map((track) => track.id);

  return (
    <Section
      title={shelf.title}
      subtitle={shelf.subtitle}
      action={
        shelf.tracks.length > 0 ? (
          <button className="text-btn" onClick={() => playYouTube(shuffled(ids))}>
            <Icon name="shuffle" size={13} /> Shuffle
          </button>
        ) : undefined
      }
    >
      {shelf.tracks.length > 0 ? (
        <TrackTable
          trackIds={ids.slice(0, 10)}
          contextIds={ids}
          showCover
          showAlbum
          showPlays={false}
          onPlay={(index) => playYouTube(ids, index)}
        />
      ) : null}
      {shelf.collections.length > 0 ? (
        <div className="card-grid">
          {shelf.collections.slice(0, 10).map((item) => (
            <YouTubeCollectionCard key={`${item.browseId}-${item.title}`} item={item} />
          ))}
        </div>
      ) : null}
    </Section>
  );
}

/** Personalised YouTube Music home shelves, mounted on top of the local home. */
export function YouTubeHomeSection() {
  const { state, loadYouTubeHome } = usePlayer();
  const [shelves, setShelves] = useState<YouTubeShelf[] | null>(null);
  const connected = state.youtube.status === 'connected';

  useEffect(() => {
    if (!connected) {
      setShelves(null);
      return;
    }
    let alive = true;
    loadYouTubeHome().then((next) => {
      if (alive) setShelves(next);
    });
    return () => {
      alive = false;
    };
  }, [connected, loadYouTubeHome, state.youtube.name]);

  if (!connected) return null;

  return (
    <>
      <div className="yt-home-head">
        <span className="pill pill--yt">
          <Icon name="youtube" size={13} /> YouTube Music
        </span>
        <span>{state.youtube.name ? `Made for ${state.youtube.name}` : 'Your personalised home'}</span>
      </div>
      {shelves === null ? (
        <p className="empty-note">Loading your YouTube Music home…</p>
      ) : shelves.length === 0 ? (
        <p className="empty-note">YouTube Music has no home shelves for this account yet.</p>
      ) : (
        shelves.slice(0, 4).map((shelf, index) => (
          <YouTubeShelfSection key={`${shelf.title}-${index}`} shelf={shelf} />
        ))
      )}
    </>
  );
}

export function YouTubeSearchSection({ query }: { query: string }) {
  const { searchYouTube, playYouTube } = usePlayer();
  const [results, setResults] = useState<YouTubeSearchResults | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (query.trim().length < 2) {
      setResults(null);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      searchYouTube(query)
        .then((next) => {
          if (alive) setResults(next);
        })
        .catch(() => {
          if (alive) setResults(null);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 320);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, searchYouTube]);

  if (query.trim().length < 2) return null;
  if (!results) {
    return loading ? (
      <Section title="YouTube Music" subtitle="Searching music.youtube.com via InnerTubeX…">
        <p className="empty-note">Querying YouTube Music…</p>
      </Section>
    ) : null;
  }

  const total =
    results.tracks.length + results.albums.length + results.artists.length + results.playlists.length;
  if (total === 0) return null;

  const trackIds = results.tracks.map((track) => track.id);

  return (
    <>
      {results.tracks.length > 0 ? (
        <Section title="YouTube Music" subtitle={`${results.tracks.length} songs streamed through InnerTubeX.`}>
          <TrackTable
            trackIds={trackIds.slice(0, 15)}
            contextIds={trackIds}
            showCover
            showAlbum
            showPlays={false}
            onPlay={(index) => playYouTube(trackIds, index)}
          />
        </Section>
      ) : null}

      {results.albums.length > 0 ? (
        <Section title="YouTube albums">
          <div className="card-grid">
            {results.albums.slice(0, 10).map((item) => (
              <YouTubeCollectionCard key={item.browseId} item={item} />
            ))}
          </div>
        </Section>
      ) : null}

      {results.artists.length > 0 ? (
        <Section title="YouTube artists">
          <div className="card-grid">
            {results.artists.slice(0, 10).map((item) => (
              <YouTubeCollectionCard key={item.browseId} item={item} />
            ))}
          </div>
        </Section>
      ) : null}

      {results.playlists.length > 0 ? (
        <Section title="YouTube playlists">
          <div className="card-grid">
            {results.playlists.slice(0, 10).map((item) => (
              <YouTubeCollectionCard key={item.browseId} item={item} />
            ))}
          </div>
        </Section>
      ) : null}
    </>
  );
}

function YouTubeLoading({ label }: { label: string }) {
  return (
    <div className="empty-state">
      <span className="empty-state__icon">
        <Icon name="youtube" size={22} />
      </span>
      <h2>Loading {label}…</h2>
      <p>Talking to music.youtube.com through InnerTubeX.</p>
    </div>
  );
}

function YouTubeMissing({ label }: { label: string }) {
  const { navigate, connectYouTube, state } = usePlayer();
  return (
    <div className="empty-state">
      <span className="empty-state__icon">
        <Icon name="youtube" size={22} />
      </span>
      <h2>{label} unavailable</h2>
      <p>
        {state.youtube.status === 'connected'
          ? 'YouTube Music did not return this page. It may be region-locked or private.'
          : 'Connect your YouTube Music session to open artist and album pages.'}
      </p>
      {state.youtube.status !== 'connected' ? (
        <button className="btn btn--solid" onClick={connectYouTube}>
          Connect YouTube Music
        </button>
      ) : (
        <button className="btn btn--ghost" onClick={() => navigate({ kind: 'search' })}>
          Search instead
        </button>
      )}
    </div>
  );
}

export function YouTubeArtistView({ id, params }: { id: string; params?: string }) {
  const { loadYouTubeArtist, playYouTube, navigate } = usePlayer();
  const [page, setPage] = useState<YouTubePage | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    setPage(undefined);
    loadYouTubeArtist(id, params).then((next) => {
      if (alive) setPage(next);
    });
    return () => {
      alive = false;
    };
  }, [id, params, loadYouTubeArtist]);

  if (page === undefined) return <YouTubeLoading label="artist" />;
  if (page === null) return <YouTubeMissing label="Artist" />;

  const header = page.header;
  const title = header?.title ?? 'YouTube artist';
  const ids = page.tracks.map((track) => track.id);
  const [hue, hue2] = huePairFromSeed(title);
  const description = header?.description
    ? `${header.description.slice(0, 300).trim()}${header.description.length > 300 ? '…' : ''}`
    : 'Artist on YouTube Music, browsed through InnerTubeX.';

  return (
    <div className="view">
      <header className="collection" style={{ '--h1': `${hue}`, '--h2': `${hue2}` } as CSSProperties}>
        <div className="collection__art">
          <Cover hue={hue} hue2={hue2} artworkURL={header?.thumbnail} size="xl" label={title} round />
        </div>
        <div className="collection__body">
          <span className="eyebrow">YouTube Music · Artist</span>
          <h1 className="collection__title">{title}</h1>
          <p className="collection__desc">{description}</p>
          <p className="collection__meta">
            {header?.subtitle ? `${header.subtitle} · ` : ''}
            {page.tracks.length} top songs
          </p>
          <div className="collection__actions">
            <button className="btn btn--solid" onClick={() => playYouTube(ids)} disabled={ids.length === 0}>
              <Icon name="play" size={16} /> Play
            </button>
            <button
              className="btn btn--ghost"
              onClick={() => playYouTube(shuffled(ids))}
              disabled={ids.length === 0}
            >
              <Icon name="shuffle" size={16} /> Shuffle
            </button>
            <button className="btn btn--plain" onClick={() => navigate({ kind: 'search' })}>
              Search YouTube Music
            </button>
          </div>
        </div>
      </header>

      {ids.length > 0 ? (
        <Section title="Top songs" subtitle={`Popular tracks from ${title}.`}>
          <TrackTable
            trackIds={ids}
            contextIds={ids}
            showCover
            showAlbum
            showPlays={false}
            onPlay={(index) => playYouTube(ids, index)}
          />
        </Section>
      ) : null}

      {page.shelves
        .filter((shelf) => shelf.collections.length > 0)
        .map((shelf, index) => (
          <Section key={`${shelf.title}-${index}`} title={shelf.title}>
            <div className="card-grid">
              {shelf.collections.slice(0, 12).map((item) => (
                <YouTubeCollectionCard key={`${item.browseId}-${item.title}`} item={item} />
              ))}
            </div>
          </Section>
        ))}
    </div>
  );
}

export function YouTubeCollectionView({ id, params }: { id: string; params?: string }) {
  const { loadYouTubeCollection, playYouTube, navigate } = usePlayer();
  const [page, setPage] = useState<YouTubePage | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    setPage(undefined);
    loadYouTubeCollection(id, params).then((next) => {
      if (alive) setPage(next);
    });
    return () => {
      alive = false;
    };
  }, [id, params, loadYouTubeCollection]);

  if (page === undefined) return <YouTubeLoading label="release" />;
  if (page === null) return <YouTubeMissing label="Release" />;

  const header = page.header;
  const title = header?.title ?? 'YouTube Music';
  const ids = page.tracks.map((track) => track.id);
  const [hue, hue2] = huePairFromSeed(title);
  const kindLabel =
    header?.kind === 'album' ? 'YouTube Music · Album' : id === 'VLLM' ? 'YouTube Music · Liked' : 'YouTube Music · Playlist';
  const totalMinutes = Math.round(page.tracks.reduce((sum, track) => sum + (track.duration || 0), 0) / 60);

  return (
    <div className="view">
      <header className="collection" style={{ '--h1': `${hue}`, '--h2': `${hue2}` } as CSSProperties}>
        <div className="collection__art">
          <Cover hue={hue} hue2={hue2} artworkURL={header?.thumbnail} size="xl" label={title} />
        </div>
        <div className="collection__body">
          <span className="eyebrow">{kindLabel}</span>
          <h1 className="collection__title">{title}</h1>
          {header?.subtitle ? <p className="collection__desc">{header.subtitle}</p> : null}
          <p className="collection__meta">
            {page.tracks.length} tracks{totalMinutes > 0 ? ` · ${totalMinutes} min` : ''} · InnerTubeX
          </p>
          <div className="collection__actions">
            <button className="btn btn--solid" onClick={() => playYouTube(ids)} disabled={ids.length === 0}>
              <Icon name="play" size={16} /> Play
            </button>
            <button
              className="btn btn--ghost"
              onClick={() => playYouTube(shuffled(ids))}
              disabled={ids.length === 0}
            >
              <Icon name="shuffle" size={16} /> Shuffle
            </button>
            <button className="btn btn--plain" onClick={() => navigate({ kind: 'search' })}>
              Search YouTube Music
            </button>
          </div>
        </div>
      </header>

      <TrackTable
        trackIds={ids}
        contextIds={ids}
        showCover
        showAlbum
        showPlays={false}
        onPlay={(index) => playYouTube(ids, index)}
        emptyMessage="YouTube Music returned no playable tracks for this page."
      />

      {page.shelves
        .filter((shelf) => shelf.collections.length > 0)
        .slice(0, 3)
        .map((shelf, index) => (
          <Section key={`${shelf.title}-${index}`} title={shelf.title}>
            <div className="card-grid">
              {shelf.collections.slice(0, 10).map((item) => (
                <YouTubeCollectionCard key={`${item.browseId}-${item.title}`} item={item} />
              ))}
            </div>
          </Section>
        ))}
    </div>
  );
}
