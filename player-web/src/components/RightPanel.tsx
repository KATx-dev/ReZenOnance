import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { formatTime, getTrack } from '../data';
import { AUTOEQ_PRESETS, usePlayer } from '../store';
import {
  AUTOEQ_CATEGORY_LABELS,
  filterLabel,
  formatFrequency,
  parseParametricEq,
  searchAutoEqProfiles,
  type AutoEqCategory,
  type AutoEqProfile,
} from '../autoeq';
import type { LyricLine, LyricsProviderChoice, PanelTab, ProviderRoute, QualityTier, ThemeId } from '../types';
import { Cover, Equalizer } from './Cover';
import { Icon, type IconName } from './Icon';

const TABS: Array<{ id: PanelTab; label: string; icon: IconName }> = [
  { id: 'queue', label: 'Queue', icon: 'queue' },
  { id: 'lyrics', label: 'Lyrics', icon: 'lyrics' },
  { id: 'eq', label: 'AutoEQ', icon: 'sliders' },
  { id: 'visuals', label: 'Visuals', icon: 'palette' },
];

const themes: Array<{ id: ThemeId; name: string; description: string; hues: [number, number] }> = [
  {
    id: 'aurora',
    name: 'Aurora',
    description: 'Follows the artwork. Violet bloom on near-black glass.',
    hues: [268, 196],
  },
  {
    id: 'sunset',
    name: 'Sunset',
    description: 'Warm ember wash with a low amber horizon.',
    hues: [18, 330],
  },
  {
    id: 'noir',
    name: 'Noir',
    description: 'Almost no colour — just depth, grain and slow light.',
    hues: [238, 268],
  },
  {
    id: 'mono',
    name: 'Mono',
    description: 'Pure greyscale for black-and-white artwork.',
    hues: [214, 228],
  },
];

export function RightPanel() {
  const { state, dispatch } = usePlayer();
  const active: PanelTab = state.panel === 'none' ? 'queue' : state.panel;

  return (
    <aside className="panel" aria-label="Player side panel">
      <div className="panel__tabs" role="tablist">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={active === tab.id}
            className={`panel__tab ${active === tab.id ? 'is-active' : ''}`.trim()}
            onClick={() => dispatch({ type: 'SET_PANEL', panel: tab.id })}
          >
            <Icon name={tab.icon} size={15} />
            {tab.label}
          </button>
        ))}
        <button
          className="icon-btn icon-btn--tiny panel__close"
          onClick={() => dispatch({ type: 'SET_PANEL', panel: 'none' })}
          aria-label="Close panel"
        >
          <Icon name="close" size={15} />
        </button>
      </div>

      <div className="panel__body">
        {active === 'queue' ? <QueueTab /> : null}
        {active === 'lyrics' ? <LyricsTab /> : null}
        {active === 'eq' ? <EqTab /> : null}
        {active === 'visuals' ? <VisualsTab /> : null}
      </div>
    </aside>
  );
}

function QueueTab() {
  const { state, dispatch, currentTrack } = usePlayer();
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const duration = currentTrack ? (state.duration > 0 ? state.duration : currentTrack.duration) : 1;
  const progress = currentTrack ? Math.min(100, (state.elapsed / Math.max(1, duration)) * 100) : 0;

  return (
    <div className="panel__section">
      <div className="panel__row">
        <h2 className="panel__title">Playing from queue</h2>
        <button className="text-btn" onClick={() => dispatch({ type: 'CLEAR_QUEUE' })}>
          Clear
        </button>
      </div>

      {currentTrack ? (
        <div className="now-card">
          <Cover
            hue={currentTrack.hue}
            hue2={currentTrack.hue2}
            artworkURL={currentTrack.artworkURL}
            size="md"
            label={currentTrack.album}
          />
          <div className="now-card__body">
            <span className="eyebrow">{currentTrack.format ? `Now playing · ${currentTrack.format}` : 'Now playing'}</span>
            <span className="now-card__title">{currentTrack.title}</span>
            <span className="now-card__artist">{currentTrack.artist}</span>
            <div className="now-card__bar">
              <span style={{ width: `${progress}%` }} />
            </div>
            <div className="now-card__times">
              <span>{formatTime(state.elapsed)}</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="panel__empty">
          <Icon name="note" size={22} />
          <p>Nothing is playing yet.</p>
          <button className="btn btn--ghost btn--sm" onClick={() => dispatch({ type: 'TOGGLE_PLAY' })}>
            Start the queue
          </button>
        </div>
      )}

      <div className="panel__row">
        <span className="panel__sub">{state.queue.length} tracks</span>
        <span className="panel__sub">Drag to reorder</span>
      </div>

      <div className="queue">
        {state.queue.map((id, index) => {
          const track = getTrack(id);
          if (!track) return null;
          const isCurrent = index === state.index;
          return (
            <div
              key={`${id}-${index}`}
              className={[
                'queue-item',
                isCurrent ? 'is-current' : '',
                overIndex === index && dragIndex !== index ? 'is-over' : '',
                dragIndex === index ? 'is-dragging' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              draggable
              onDragStart={() => setDragIndex(index)}
              onDragEnd={() => {
                setDragIndex(null);
                setOverIndex(null);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setOverIndex(index);
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragIndex !== null) dispatch({ type: 'MOVE_IN_QUEUE', from: dragIndex, to: index });
                setDragIndex(null);
                setOverIndex(null);
              }}
              onDoubleClick={() => dispatch({ type: 'JUMP_QUEUE', index })}
            >
              <span className="queue-item__handle" aria-hidden="true">
                <Icon name="drag" size={13} />
              </span>
              <button
                className="queue-item__play"
                onClick={() => dispatch({ type: 'JUMP_QUEUE', index })}
                aria-label={`Play ${track.title}`}
              >
                {isCurrent ? (
                  <Equalizer playing={state.isPlaying} />
                ) : (
                  <Cover hue={track.hue} hue2={track.hue2} artworkURL={track.artworkURL} size="xs" />
                )}
              </button>
              <div className="queue-item__meta">
                <span className="queue-item__title">{track.title}</span>
                <span className="queue-item__artist">{track.artist}</span>
              </div>
              <span className="queue-item__time">{formatTime(track.duration)}</span>
              <button
                className="icon-btn icon-btn--tiny queue-item__remove"
                onClick={() => dispatch({ type: 'REMOVE_FROM_QUEUE', index })}
                aria-label={`Remove ${track.title} from queue`}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const LYRICS_PROVIDERS: Array<{ id: LyricsProviderChoice; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'YouLy+ first, then LRCLIB' },
  { id: 'youlyplus', label: 'YouLy+', hint: 'Word-by-word synced lyrics' },
  { id: 'lrclib', label: 'LRCLIB', hint: 'Crowdsourced line-synced lyrics' },
];

function lyricLineClass(index: number, activeIndex: number): string {
  return ['lyrics__line', index === activeIndex ? 'is-active' : '', index < activeIndex ? 'is-past' : '']
    .filter(Boolean)
    .join(' ');
}

export function WordSyncedLine({
  line,
  elapsed,
  active,
}: {
  line: LyricLine;
  elapsed: number;
  active: boolean;
}) {
  if (!active || !line.words || line.words.length === 0) {
    return <>{line.text}</>;
  }
  return (
    <>
      {line.words.map((word, index) => (
        <span
          key={`${word.t}-${index}`}
          className={`lyrics__word ${word.t <= elapsed ? 'is-sung' : ''}`.trim()}
        >
          {word.text}
        </span>
      ))}
    </>
  );
}

function LyricsTab() {
  const { state, dispatch, currentTrack, seek, setFullscreen } = usePlayer();
  const activeRef = useRef<HTMLButtonElement>(null);

  const activeIndex = currentTrack
    ? currentTrack.lyrics.reduce((acc, line, index) => (line.t <= state.elapsed ? index : acc), -1)
    : -1;

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeIndex, currentTrack?.id]);

  if (!currentTrack) {
    return (
      <div className="panel__empty">
        <Icon name="lyrics" size={22} />
        <p>Lyrics appear here once a track is playing.</p>
      </div>
    );
  }

  const statusText =
    state.lyricsStatus === 'loading'
      ? 'Searching YouLy+ and LRCLIB…'
      : state.lyricsStatus === 'none'
        ? 'No lyrics indexed for this track.'
        : state.lyricsStatus === 'ready'
          ? `Synced via ${state.lyricsSource ?? 'lyrics provider'}`
          : '';

  return (
    <div className="panel__section">
      <div className="lyrics-head">
        <Cover hue={currentTrack.hue} hue2={currentTrack.hue2} artworkURL={currentTrack.artworkURL} size="sm" />
        <div>
          <span className="lyrics-head__title">{currentTrack.title}</span>
          <span className="lyrics-head__artist">{currentTrack.artist}</span>
        </div>
      </div>

      <div className="lyrics-providers" role="group" aria-label="Lyrics provider">
        {LYRICS_PROVIDERS.map((provider) => (
          <button
            key={provider.id}
            className={`eq-pill ${state.lyricsProvider === provider.id ? 'is-active' : ''}`.trim()}
            title={provider.hint}
            onClick={() => dispatch({ type: 'SET_LYRICS_PROVIDER', provider: provider.id })}
          >
            {provider.label}
          </button>
        ))}
      </div>

      <div className="lyrics">
        {currentTrack.lyrics.length === 0 ? (
          <p className="empty-note">{statusText || 'Searching for synced lyrics…'}</p>
        ) : (
          currentTrack.lyrics.map((line, index) => (
            <button
              key={`${line.t}-${index}`}
              ref={index === activeIndex ? activeRef : undefined}
              className={lyricLineClass(index, activeIndex)}
              onClick={() => seek(line.t)}
            >
              <WordSyncedLine line={line} elapsed={state.elapsed} active={index === activeIndex} />
            </button>
          ))
        )}
      </div>

      {currentTrack.lyrics.length > 0 ? (
        <div className="lyrics-meta">
          <span>{statusText}</span>
          {currentTrack.lyrics.some((line) => line.words?.length) ? <span className="badge">Word sync</span> : null}
        </div>
      ) : null}

      <button className="btn btn--ghost btn--sm lyrics-fullscreen-btn" onClick={() => setFullscreen('lyrics')}>
        <Icon name="expand" size={15} />
        Fullscreen lyrics
      </button>

      <p className="panel__footnote">
        YouLy+ (LyricsPlus) provides word-level timing; LRCLIB is the automatic fallback. Click any line to seek.
      </p>
    </div>
  );
}

const ROUTES: Array<{ route: ProviderRoute; label: string; sub: string }> = [
  { route: '', label: 'Master Engine', sub: 'Parallel race across all active lossless sources' },
  { route: '/p/qobuz', label: 'Direct Qobuz', sub: 'Force /p/qobuz signed pool' },
  { route: '/p/tidal', label: 'Direct Tidal', sub: 'Force /p/tidal Hi-Res & Dolby Atmos pool' },
  { route: '/p/arcod', label: 'Arcod Split', sub: 'Force /p/arcod hi-res mirror' },
  { route: '/p/monochrome', label: 'Monochrome Split', sub: 'Force /p/monochrome FLAC cluster' },
  { route: '/p/ytmusic', label: 'YouTube Music', sub: 'InnerTubeX search, streams and your Google library' },
];

const QUALITIES: Array<{ tier: QualityTier; label: string }> = [
  { tier: 'LOSSLESS', label: 'FLAC Lossless' },
  { tier: 'DOLBY_ATMOS', label: 'Dolby Atmos' },
  { tier: 'HIGH', label: '320kbps AAC' },
  { tier: 'LOW', label: 'Data Saver' },
];

const EQ_CATEGORIES: Array<AutoEqCategory | 'all'> = ['all', 'over-ear', 'in-ear', 'earbud'];

function EqTab() {
  const { state, dispatch } = usePlayer();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<AutoEqCategory | 'all'>('all');
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState('');

  const results = useMemo(() => searchAutoEqProfiles(query, category), [query, category]);
  const activeProfile = results.find((profile) => profile.id === state.eqPreset) ?? null;

  const applyProfile = (profile: AutoEqProfile) => {
    dispatch({
      type: 'SET_EQ_PROFILE',
      profileId: profile.id,
      preamp: profile.preamp,
      filters: profile.filters,
      label: `${profile.name} · AutoEQ`,
    });
  };

  const applyImport = () => {
    const parsed = parseParametricEq(importText);
    if (!parsed) {
      setImportError('No AutoEQ filters found. Paste a ParametricEQ.txt file.');
      return;
    }
    dispatch({
      type: 'SET_EQ_PROFILE',
      profileId: parsed.id,
      preamp: parsed.preamp,
      filters: parsed.filters,
      label: `Imported · ${parsed.filters.length} filters`,
    });
    setImportError('');
    setImportText('');
    setImportOpen(false);
  };

  return (
    <div className="panel__section">
      <div>
        <h2 className="panel__title">AutoEQ &amp; Engine</h2>
        <p className="panel__copy">
          Full parametric AutoEQ: {searchAutoEqProfiles('', 'all').length} measured headphone profiles, preamp
          compensation and a live biquad chain.
        </p>
      </div>

      <div className="eq-block">
        <span className="eyebrow">Addon Route</span>
        <div className="eq-pills">
          {ROUTES.map((item) => (
            <button
              key={item.label}
              className={`eq-pill ${state.providerRoute === item.route ? 'is-active' : ''}`.trim()}
              onClick={() => dispatch({ type: 'SET_PROVIDER_ROUTE', route: item.route })}
              title={item.sub}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="eq-block">
        <span className="eyebrow">Stream Quality</span>
        <div className="eq-pills">
          {QUALITIES.map((q) => (
            <button
              key={q.tier}
              className={`eq-pill ${state.quality === q.tier ? 'is-active' : ''}`.trim()}
              onClick={() => dispatch({ type: 'SET_QUALITY', quality: q.tier })}
            >
              {q.label}
            </button>
          ))}
        </div>
      </div>

      <div className="eq-block">
        <div className="panel__row">
          <span className="eyebrow">AutoEQ Headphone Profiles</span>
          <button
            className="text-btn"
            onClick={() => dispatch({ type: 'SET_EQ_PRESET', preset: 'flat' })}
            title="Reset to flat"
          >
            Reset
          </button>
        </div>
        <label className="eq-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            value={query}
            placeholder="Search headphones or IEMs…"
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search AutoEQ profiles"
          />
        </label>
        <div className="eq-pills eq-pills--wrap">
          {EQ_CATEGORIES.map((item) => (
            <button
              key={item}
              className={`eq-pill ${category === item ? 'is-active' : ''}`.trim()}
              onClick={() => setCategory(item)}
            >
              {AUTOEQ_CATEGORY_LABELS[item]}
            </button>
          ))}
        </div>

        <div className="autoeq-list" role="listbox" aria-label="AutoEQ profiles">
          {results.length === 0 ? <p className="empty-note">No profiles match that search.</p> : null}
          {results.map((profile) => (
            <button
              key={profile.id}
              role="option"
              aria-selected={state.eqPreset === profile.id}
              className={`autoeq-item ${state.eqPreset === profile.id ? 'is-active' : ''}`.trim()}
              onClick={() => applyProfile(profile)}
            >
              <span className="autoeq-item__name">{profile.name}</span>
              <span className="autoeq-item__meta">
                {AUTOEQ_CATEGORY_LABELS[profile.category]} · {profile.filters.length} filters · {profile.preamp} dB
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="eq-current">
        <div className="eq-current__head">
          <div>
            <span className="eyebrow">Active correction</span>
            <h3>{state.eqLabel}</h3>
          </div>
          <span className="badge">{state.eqFilters.length} bands</span>
        </div>

        <div className="eq-band">
          <span className="eq-band__freq">Preamp</span>
          <input
            type="range"
            className="slider"
            min={-24}
            max={12}
            step={0.1}
            value={state.eqPreamp}
            aria-label="AutoEQ preamp"
            onChange={(event) => dispatch({ type: 'SET_EQ_PREAMP', value: Number(event.target.value) })}
            style={{ '--progress': `${((state.eqPreamp + 24) / 36) * 100}%` } as CSSProperties}
          />
          <span className="eq-band__val">{state.eqPreamp > 0 ? `+${state.eqPreamp}` : state.eqPreamp} dB</span>
        </div>

        <div className="eq-bands">
          {state.eqFilters.map((filter, index) => (
            <div key={`${filter.type}-${filter.f}-${index}`} className="eq-band">
              <span className="eq-band__freq" title={filterLabel(filter)}>
                {formatFrequency(filter.f)}
              </span>
              <input
                type="range"
                className="slider"
                min={-18}
                max={18}
                step={0.1}
                value={filter.g}
                aria-label={`${formatFrequency(filter.f)} gain`}
                onChange={(event) => dispatch({ type: 'SET_EQ_FILTER', index, gain: Number(event.target.value) })}
                style={{ '--progress': `${((filter.g + 18) / 36) * 100}%` } as CSSProperties}
              />
              <span className="eq-band__val">{filter.g > 0 ? `+${filter.g}` : filter.g} dB</span>
            </div>
          ))}
        </div>
      </div>

      <div className="eq-block">
        <span className="eyebrow">Target Curves</span>
        <div className="eq-pills">
          {Object.entries(AUTOEQ_PRESETS).map(([key, preset]) => (
            <button
              key={key}
              className={`eq-pill ${state.eqPreset === key ? 'is-active' : ''}`.trim()}
              onClick={() => dispatch({ type: 'SET_EQ_PRESET', preset: key })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <div className="eq-block">
        <button className="text-btn" onClick={() => setImportOpen((open) => !open)}>
          {importOpen ? 'Hide AutoEQ import' : 'Import ParametricEQ.txt'}
        </button>
        {importOpen ? (
          <div className="eq-import">
            <textarea
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
              placeholder={'Preamp: -6.3 dB\nFilter 1: ON PK Fc 125 Hz Gain -2.7 dB Q 0.55'}
              rows={5}
              aria-label="AutoEQ ParametricEQ text"
            />
            {importError ? <p className="eq-import__error">{importError}</p> : null}
            <button className="btn btn--solid btn--sm" onClick={applyImport} disabled={!importText.trim()}>
              Apply correction
            </button>
          </div>
        ) : null}
      </div>

      {activeProfile ? (
        <p className="panel__footnote">
          {activeProfile.name} · {activeProfile.source} measurement · preamp {activeProfile.preamp} dB. Filters run
          in the Web Audio graph, so they apply to every source including the YouTube proxy.
        </p>
      ) : (
        <p className="panel__footnote">
          Profiles from the AutoEQ project (oratory1990 measurements). Everything is applied client-side through
          biquad filters and a preamp stage.
        </p>
      )}
    </div>
  );
}

function VisualsTab() {
  const { state, dispatch, currentTrack } = usePlayer();
  const hue = currentTrack?.hue ?? 268;
  const hue2 = currentTrack?.hue2 ?? 196;

  return (
    <div className="panel__section">
      <div>
        <h2 className="panel__title">Backgrounds</h2>
        <p className="panel__copy">
          The stage follows the current artwork — change the mood and every surface picks it up.
        </p>
      </div>

      <div className="palette-preview">
        <div
          className="palette-preview__swatch"
          style={{ background: `linear-gradient(135deg, hsl(${hue} 85% 62%), hsl(${hue2} 80% 55%))` }}
        />
        <div className="palette-preview__meta">
          <span>Live palette</span>
          <small>
            hsl({hue}) / hsl({hue2})
          </small>
        </div>
      </div>

      <div className="theme-list">
        {themes.map((theme) => (
          <button
            key={theme.id}
            className={`theme-card ${state.theme === theme.id ? 'is-active' : ''}`.trim()}
            onClick={() => dispatch({ type: 'SET_THEME', theme: theme.id })}
            aria-pressed={state.theme === theme.id}
          >
            <span
              className="theme-card__swatch"
              style={{
                background: `radial-gradient(120% 120% at 20% 10%, hsl(${theme.hues[0]} 80% 55% / 0.9), transparent 60%), radial-gradient(120% 120% at 90% 90%, hsl(${theme.hues[1]} 80% 45% / 0.8), transparent 65%), #0b0b12`,
              }}
            />
            <span className="theme-card__body">
              <span className="theme-card__name">{theme.name}</span>
              <span className="theme-card__desc">{theme.description}</span>
            </span>
            {state.theme === theme.id ? (
              <span className="theme-card__check">
                <Icon name="check" size={13} />
              </span>
            ) : null}
          </button>
        ))}
      </div>

      <div className="shortcuts">
        <h3>Keyboard</h3>
        <ul>
          <li>
            <kbd>Space</kbd> play / pause
          </li>
          <li>
            <kbd>←</kbd> <kbd>→</kbd> seek 5s
          </li>
          <li>
            <kbd>Shift</kbd> + <kbd>←</kbd>/<kbd>→</kbd> previous / next
          </li>
          <li>
            <kbd>F</kbd> fullscreen player · <kbd>Shift</kbd>+<kbd>F</kbd> fullscreen lyrics
          </li>
          <li>
            <kbd>Esc</kbd> close fullscreen · <kbd>L</kbd> lyrics · <kbd>Q</kbd> queue · <kbd>E</kbd> eq
          </li>
          <li>
            <kbd>/</kbd> focus search
          </li>
        </ul>
      </div>

      <p className="panel__footnote">
        Themes are CSS variables on <code>[data-theme]</code> in <code>src/styles.css</code>.
      </p>
    </div>
  );
}
