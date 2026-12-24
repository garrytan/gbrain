import React, { useState, useEffect, useRef } from 'react';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { AgentsPage } from './pages/Agents';
import { RequestLogPage } from './pages/RequestLog';
import { CalibrationPage } from './pages/Calibration';
import { JobsWatchPage } from './pages/JobsWatch';
import { CredentialsPage } from './pages/Credentials';
import { OAuthConsentPage } from './pages/OAuthConsent';
import { pendingOAuthRequest } from './lib/oauth-request';
import { api, ApiError, pageBeforeLogin } from './api';

type Page = 'login' | 'dashboard' | 'agents' | 'credentials' | 'log' | 'calibration' | 'jobs' | 'oauth-consent';

const NAV: [Page, string][] = [
  ['dashboard', 'Dashboard'],
  ['agents', 'Agents'],
  ['credentials', 'Credentials'],
  ['log', 'Request Log'],
  ['calibration', 'Calibration'],
  ['jobs', 'Jobs Watch'],
];

function getPage(): Page {
  const hash = window.location.hash.replace('#', '').split('?')[0] || 'dashboard';
  if (hash === 'keys') return 'credentials'; // the page's name in links from before
  if (pendingOAuthRequest() && hash === 'dashboard') return 'oauth-consent';
  if (['login', 'dashboard', 'agents', 'credentials', 'log', 'calibration', 'jobs', 'oauth-consent'].includes(hash)) return hash as Page;
  return 'dashboard';
}

export function App() {
  const [page, setPage] = useState<Page>(getPage);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onHash = () => setPage(getPage());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = (p: Page) => {
    window.location.hash = p;
    setPage(p);
  };

  const closeMenu = () => {
    if (!menuOpen) return;
    setMenuOpen(false);
    menuButton.current?.focus();
  };

  if (page === 'login') {
    return <LoginPage onLogin={() => { const back = pageBeforeLogin(); if (back) window.location.hash = back; else navigate(pendingOAuthRequest() ? 'oauth-consent' : 'dashboard'); }} />;
  }

  const handleLogOut = async () => {
    try { await api.signOut(); }
    catch (cause) { // a sign-in the server no longer knows is over already
      if (!(cause instanceof ApiError && cause.status === 401)) { alert('You are still signed in, because GBrain did not answer. Try again.'); return; }
    }
    setMenuOpen(false);
    navigate('login');
  };

  const handleSignOutEverywhere = async () => {
    if (!confirm('Sign out every active admin session, including other browsers and tabs? Each one will need to re-authenticate via a fresh magic link.')) {
      return;
    }
    try {
      await api.signOutEverywhere();
    } catch {
      // Even if the call fails, push to login — cookie is likely already invalid.
    }
    setMenuOpen(false);
    navigate('login');
  };

  return (
    <div className="app">
      <nav className="sidebar" aria-label="Admin pages" onKeyDown={e => { if (e.key === 'Escape') closeMenu(); }}>
        <div className="sidebar-header">
          <div className="sidebar-logo">GBrain</div>
          <button ref={menuButton} type="button" className="menu-button" aria-expanded={menuOpen} aria-controls="admin-menu"
                  onClick={() => setMenuOpen(open => !open)}>{menuOpen ? 'Close' : 'Menu'}</button>
        </div>
        <div id="admin-menu" className={`sidebar-menu ${menuOpen ? 'open' : ''}`}>
          <div className="sidebar-nav">
            {NAV.map(([target, label]) => (
              <a key={target} href={`#${target}`} className={`nav-item ${page === target ? 'active' : ''}`}
                 aria-current={page === target ? 'page' : undefined}
                 onClick={e => {
                   if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                   navigate(target);
                   closeMenu();
                 }}>{label}</a>
            ))}
          </div>
          <div className="sidebar-foot">
            <button type="button" className="sidebar-button" onClick={handleLogOut} title="Sign out of this browser">Log out</button>
            <button type="button" className="sidebar-button" onClick={handleSignOutEverywhere} title="Revoke every active admin session — every browser, every tab">Sign out everywhere</button>
          </div>
        </div>
      </nav>
      <main className="main">
        {page === 'dashboard' && <DashboardPage />}
        {page === 'agents' && <AgentsPage />}
        {page === 'credentials' && <CredentialsPage />}
        {page === 'log' && <RequestLogPage />}
        {page === 'calibration' && <CalibrationPage />}
        {page === 'jobs' && <JobsWatchPage />}
        {page === 'oauth-consent' && <OAuthConsentPage />}
      </main>
    </div>
  );
}
