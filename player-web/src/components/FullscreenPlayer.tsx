import { useEffect, useMemo, useRef, type CSSProperties } from 'react';
import { formatTime } from '../data';
import { usePlayer } from '../store';
import type { LyricLine } from '../types';
import { Cover } from './Cover';
import { Icon } from './Icon';
import { WordSyncedLine } from './RightPanel';

export function FullscreenPlayer() {
  const { state, dispatch, currentTrack, togglePlay, next, prev, seek, isLiked, toggleLike, setFullscreen } =
    usePlayer();
  const rootRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLParagraphElement>(null);
  const lyricsOnly = state.fullscreen === 'lyrics';
  const track = currentTrack;
  const duration = state.duration > 0 ? state.duration : (track?.duration ?? 1);
  const progress = Math.min(100, (state.elapsed / Math.max(1, duration)) * 100);

  const activeIndex = useMemo(
    () => (track ? track.lyrics.reduce((acc, line, index) => (line.t <= state.elapsed ? index : acc), -1) : -1),
    [track, state.elapsed],
  );

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeIndex, track?.id]);

  // Enter native fullscreen while the player page is open.
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    if (!document.fullscreenElement) {
      element.requestFullscreen?.().catch(() => {});
    }
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) dispatch({ type: 'SET_FULLSCREEN', mode: 'closed' });
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    };
  }, [dispatch]);

  if (state.fullscreen === 'closed') return null;

  const close = () => setFullscreen('closed');
  const background = track?.artworkURL
    ? ({ '--fs-art': `url("${track.artworkURL.replace(/"/g, '%22')}")` } as CSSProperties)
    : ({} as CSSProperties);

  const metaStyle = {
    '--fs-h1': `${track?.hue ?? 268}`,
    '--fs-h2': `${track?.hue2 ?? 196}`,
  } as CSSProperties;

  return (
    <div
      ref={rootRef}
      className={`fullscreen ${lyricsOnly ? 'is-lyrics-only' : ''}`.trim()}
      data-theme={state.theme}
      style={{ ...metaStyle, ...background }}
      role="dialog"
      aria-label="Fullscreen player"
      aria-modal="true"
    >
      <div className="fullscreen__backdrop" aria-hidden="true">
        <span className="fullscreen__art-bg" />
        <span className="fullscreen__veil" />
      </div>

      <header className="fullscreen__top">
        <div className="fullscreen__brand">
          <span className="brand__mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </span>
          <span>ReZenOnance · Now playing</span>
        </div>
        <div className="fullscreen__actions">
          <button
            className={`icon-btn ${lyricsOnly ? 'is-active' : ''}`.trim()}
            onClick={() => setFullscreen(lyricsOnly ? 'player' : 'lyrics')}
            aria-label={lyricsOnly ? 'Show artwork' : 'Lyrics only'}
            title={lyricsOnly ? 'Show artwork' : 'Fullscreen lyrics'}
          >
            <Icon name={lyricsOnly ? 'palette' : 'lyrics'} size={18} />
          </button>
          <button
            className="icon-btn"
            onClick={() => {
              if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
              else rootRef.current?.requestFullscreen?.().catch(() => {});
            }}
            aria-label="Toggle browser fullscreen"
          >
            <Icon name={document.fullscreenElement ? 'compress' : 'expand'} size={18} />
          </button>
          <button className="icon-btn" onClick={close} aria-label="Close fullscreen player">
            <Icon name="close" size={19} />
          </button>
        </div>
      </header>

      {!track ? (
        <div className="fullscreen__empty">
          <Icon name="note" size={32} />
          <h2>Nothing playing</h2>
          <p>Pick a track from the library to open the fullscreen player.</p>
          <button className="btn btn--solid" onClick={close}>
            Back to the player
          </button>
        </div>
      ) : (
        <>
          <div className="fullscreen__stage">
            {!lyricsOnly ? (
              <div className="fullscreen__art">
                <div className="fullscreen__cover">
                  <Cover
                    hue={track.hue}
                    hue2={track.hue2}
                    artworkURL={track.artworkURL}
                    label={track.album}
                    size="fill"
                  />
                </div>
                <div className="fullscreen__track">
                  <span className="eyebrow">Now playing</span>
                  <h1>{track.title}</h1>
                  <p>{track.artist}</p>
                  <div className="fullscreen__badges">
                    <span className="badge">{track.format?.toUpperCase() ?? 'LOSSLESS'}</span>
                    {track.audioQuality ? <span className="badge badge--quiet">{track.audioQuality}</span> : null}
                    {track.atmos ? <span className="badge badge--quiet">Dolby Atmos</span> : null}
                  </div>
                </div>
              </div>
            ) : null}

            <div className={`fullscreen__lyrics-wrap ${lyricsOnly ? 'is-only' : ''}`.trim()}>
              <div className="fullscreen__lyrics-head">
                <span className="eyebrow">Lyrics</span>
                {lyricsOnly ? (
                  <span className="fullscreen__lyrics-track">
                    {track.title} · {track.artist}
                  </span>
                ) : null}
                <span className="fullscreen__lyrics-source">
                  {state.lyricsStatus === 'loading'
                    ? 'Searching YouLy+…'
                    : state.lyricsStatus === 'ready'
                      ? state.lyricsSource ?? 'Synced'
                      : state.lyricsStatus === 'none'
                        ? 'No lyrics indexed'
                        : ''}
                </span>
              </div>

              <div className="fullscreen__lyrics" aria-live="polite">
                {track.lyrics.length === 0 ? (
                  <p className="fullscreen__lyrics-empty">
                    {state.lyricsStatus === 'loading'
                      ? 'Looking for word-synced lyrics…'
                      : 'No synced lyrics for this track yet. Try another lyrics provider from the side panel.'}
                  </p>
                ) : (
                  track.lyrics.map((line: LyricLine, index: number) => (
                    <p
                      key={`${line.t}-${index}`}
                      ref={index === activeIndex ? activeRef : undefined}
                      className={[
                        'fullscreen__line',
                        index === activeIndex ? 'is-active' : '',
                        index < activeIndex ? 'is-past' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onClick={() => seek(line.t)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          seek(line.t);
                        }
                      }}
                    >
                      <WordSyncedLine line={line} elapsed={state.elapsed} active={index === activeIndex} />
                    </p>
                  ))
                )}
              </div>
            </div>
          </div>

          <footer className="fullscreen__footer">
            <div className="fullscreen__timeline">
              <span>{formatTime(state.elapsed)}</span>
              <input
                className="slider"
                type="range"
                min={0}
                max={duration}
                step={1}
                value={Math.min(state.elapsed, duration)}
                onChange={(event) => seek(Number(event.target.value))}
                style={{ '--progress': `${progress}%` } as CSSProperties}
                aria-label="Seek"
              />
              <span>{formatTime(duration)}</span>
            </div>

            <div className="fullscreen__controls">
              <button
                className={`icon-btn ${state.shuffle ? 'is-active' : ''}`.trim()}
                onClick={() => dispatch({ type: 'TOGGLE_SHUFFLE' })}
                aria-label="Shuffle"
              >
                <Icon name="shuffle" size={19} />
              </button>
              <button className="icon-btn" onClick={prev} aria-label="Previous track">
                <Icon name="prev" size={22} />
              </button>
              <button className="play-btn play-btn--lg" onClick={togglePlay} aria-label={state.isPlaying ? 'Pause' : 'Play'}>
                <Icon name={state.isPlaying ? 'pause' : 'play'} size={26} />
              </button>
              <button className="icon-btn" onClick={next} aria-label="Next track">
                <Icon name="next" size={22} />
              </button>
              <button
                className={`icon-btn ${state.repeat !== 'off' ? 'is-active' : ''}`.trim()}
                onClick={() => dispatch({ type: 'CYCLE_REPEAT' })}
                aria-label={`Repeat: ${state.repeat}`}
              >
                <Icon name={state.repeat === 'one' ? 'repeatOne' : 'repeat'} size={19} />
              </button>
            </div>

            <div className="fullscreen__side">
              <button
                className={`icon-btn ${isLiked(track.id) ? 'is-liked' : ''}`.trim()}
                onClick={() => toggleLike(track.id)}
                aria-label={isLiked(track.id) ? 'Remove from liked songs' : 'Add to liked songs'}
              >
                <Icon name={isLiked(track.id) ? 'heartFilled' : 'heart'} size={19} />
              </button>
              <div className="volume">
                <button
                  className="icon-btn"
                  onClick={() => dispatch({ type: 'TOGGLE_MUTE' })}
                  aria-label={state.muted ? 'Unmute' : 'Mute'}
                >
                  <Icon name={state.muted ? 'volumeMute' : 'volume'} size={18} />
                </button>
                <input
                  className="slider slider--volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={state.muted ? 0 : state.volume}
                  onChange={(event) => dispatch({ type: 'SET_VOLUME', value: Number(event.target.value) })}
                  aria-label="Volume"
                />
              </div>
            </div>
          </footer>
        </>
      )}
    </div>
  );
}
