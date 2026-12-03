import { useEffect, useRef, useState } from 'react';
import { usePlayer } from '../store';
import { Icon } from './Icon';

interface YouTubeLoginModalProps {
  open: boolean;
  onClose: () => void;
}

/**
 * YouTube Music has no third-party API, so "sign in" means reusing the session
 * cookie music.youtube.com already issued. The browser can't read that cookie
 * for another origin, so the user copies the Cookie header once and the server
 * keeps it in a signed HttpOnly cookie.
 */
export function YouTubeLoginModal({ open, onClose }: YouTubeLoginModalProps) {
  const { dispatch, refreshYouTube, toast } = usePlayer();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(false);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const submit = async () => {
    if (busy) return;
    if (!value.trim()) {
      setError('Paste the Cookie header from music.youtube.com first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/ytmusic/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: value }),
      });
      const data = (await res.json().catch(() => null)) as
        | { connected?: boolean; user?: { name?: string; avatar?: string }; error?: string }
        | null;
      if (!res.ok || !data?.connected) {
        setError(data?.error || 'YouTube Music rejected those cookies. Copy a fresh Cookie header while signed in.');
        return;
      }
      dispatch({
        type: 'SET_YOUTUBE',
        youtube: {
          status: 'connected',
          name: data.user?.name,
          avatar: data.user?.avatar,
          playlists: [],
          error: undefined,
        },
      });
      setValue('');
      onClose();
      toast(`Connected to YouTube Music${data.user?.name ? ` as ${data.user.name}` : ''}`);
      refreshYouTube().catch(() => {});
    } catch {
      setError('Could not reach the ReZenOnance server. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="yt-login-title"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal__card modal__card--wide">
        <header className="modal__head">
          <div>
            <span className="eyebrow">YouTube Music · InnerTubeX</span>
            <h2 id="yt-login-title">Connect your account</h2>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--tiny"
            onClick={onClose}
            aria-label="Close dialog"
            disabled={busy}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <p className="yt-login__lead">
          Sign in on <strong>music.youtube.com</strong> itself — no Google OAuth app, no API key. The player reuses that
          browser session through InnerTube and keeps it on the server only.
        </p>

        <ol className="yt-login__steps">
          <li>
            <a className="btn btn--ghost btn--sm" href="https://music.youtube.com" target="_blank" rel="noreferrer">
              <Icon name="youtube" size={15} />
              Open YouTube Music
            </a>
            <span>and sign in with the Google account that owns your likes and playlists.</span>
          </li>
          <li>
            Open DevTools (<kbd>F12</kbd>) → <strong>Network</strong>, then filter for <code>browse</code> and click any
            playlist or reload the page.
          </li>
          <li>
            Select a <code>youtubei/v1/browse</code> request → <strong>Headers</strong> → right-click the{' '}
            <code>cookie</code> request header → <strong>Copy value</strong>.
          </li>
          <li>
            Paste it below. A Netscape <code>cookies.txt</code> export for youtube.com works too.
          </li>
        </ol>

        <label className="field">
          <span>Cookie header</span>
          <textarea
            ref={inputRef}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="SAPISID=…; __Secure-3PSID=…; __Secure-3PAPISID=…; LOGIN_INFO=…"
            rows={5}
            spellCheck={false}
            autoComplete="off"
          />
        </label>

        {error ? (
          <p className="yt-login__error" role="alert">
            <Icon name="close" size={13} /> {error}
          </p>
        ) : null}

        <p className="yt-login__note">
          <Icon name="check" size={13} /> Cookies stay in a signed, HttpOnly session cookie on this server and are never
          sent back to the browser. Disconnect any time to delete them.
        </p>

        <footer className="modal__foot">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn--solid" onClick={submit} disabled={busy}>
            {busy ? 'Verifying with InnerTube…' : 'Connect YouTube Music'}
          </button>
        </footer>
      </div>
    </div>
  );
}
