import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Bell, Settings as SettingsIcon, Lock, MoreVertical, LogOut, MessageCircle } from 'lucide-react';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { PreferencesProvider, usePreferences } from './contexts/PreferencesContext';
import Auth from './components/Auth';
import Dashboard from './components/Dashboard';
import Budget from './components/Budget';
import Transactions from './components/Transactions';
import Reports from './components/Reports';
import Accounts from './components/Accounts';
import Settings from './components/Settings';
import OnboardingWizard from './components/OnboardingWizard';
import Assistant from './components/Assistant';
import BrandLogo from './components/BrandLogo';
import { useFinanceData } from './hooks/useFinanceData';
import { useInstall } from './pwa';
import { notify, registerPush } from './notifications';
import { DEMO } from './demo';
import { isPersonal } from './projects';
import { isPaidOff } from './debts';
import { isoDate, netPosition } from './reports';
import './App.css';

const TABS = [
  { id: 'dashboard',    label: 'Dashboard',   icon: '◉' },
  { id: 'budget',       label: 'Budget',       icon: '◎' },
  { id: 'transactions', label: 'Transactions', icon: '≡' },
  { id: 'accounts',     label: 'Accounts',     icon: '⬡' },
  { id: 'reports',      label: 'Reports',      icon: '▤' },
];

const TODAY          = new Date().toISOString().slice(0, 10);
const NUDGE_KEY      = `nudge-dismissed-${TODAY}`;
const ONBOARD_SKIP_KEY = 'onboarding-skipped';
const INSTALL_DISMISS_KEY = 'install-banner-dismissed';
// In local demo mode ?ask=question opens the Ask panel with that question answered ("|" between several)
const DEMO_ASK = DEMO ? new URLSearchParams(window.location.search).get('ask') : null;

// ─── PIN Lock Screen ───────────────────────────────────────────────────────

function PinLock({ pinHash, onUnlock }) {
  const [pin,   setPin]   = useState('');
  const [error, setError] = useState('');
  const [busy,  setBusy]  = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (pin.length !== 4) return;
    setBusy(true);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pin))
      .then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join(''));
    if (hash === pinHash) {
      onUnlock();
    } else {
      setError('Incorrect PIN. Try again.');
      setPin('');
    }
    setBusy(false);
  };

  return (
    <div className="pin-lock-overlay">
      <div className="pin-lock-card">
        <div className="pin-lock-icon"><Lock size={32} strokeWidth={1.4} color="#00e676" /></div>
        <h2 className="pin-lock-title">App Locked</h2>
        <p className="pin-lock-sub">Enter your PIN to continue</p>
        <form onSubmit={handleSubmit}>
          <input
            type="password" inputMode="numeric" pattern="[0-9]*" maxLength={4}
            className="pin-lock-input"
            value={pin}
            onChange={e => { setPin(e.target.value.replace(/\D/g,'').slice(0,4)); setError(''); }}
            placeholder="••••"
            autoFocus
          />
          {error && <p className="pin-lock-error">{error}</p>}
          <button type="submit" className="btn-pill" style={{ width: '100%', marginTop: 16 }} disabled={pin.length !== 4 || busy}>
            Unlock
          </button>
        </form>
      </div>
    </div>
  );
}

// ─── Main App Content ──────────────────────────────────────────────────────

function AppContent() {
  const { currentUser, logout } = useAuth();
  const { prefs, locked, setLocked, prefsLoading, baseCurrency, toBase, fmt } = usePreferences();
  const install = useInstall();
  const [installDismissed, setInstallDismissed] = useState(() => {
    try { return !!localStorage.getItem(INSTALL_DISMISS_KEY); } catch { return false; }
  });
  const dismissInstall = () => {
    try { localStorage.setItem(INSTALL_DISMISS_KEY, '1'); } catch { /* storage unavailable */ }
    setInstallDismissed(true);
  };
  const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
  const showInstallBanner = isMobile && !installDismissed && (install.canPrompt || install.iosManual);

  // Push tokens can rotate; refresh this device's registration once per session
  useEffect(() => { if (currentUser?.uid) registerPush(currentUser.uid); }, [currentUser?.uid]);
  // In local demo mode ?tab=budget etc. opens a specific page (for UI reviews/screenshots)
  const [activeTab, setActiveTab] = useState(() =>
    (DEMO && new URLSearchParams(window.location.search).get('tab')) || 'dashboard');
  const [showNudge, setShowNudge] = useState(false);
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const mobileMenuRef = useRef(null);
  // Ask panel: questions about your own figures, answered on the device
  const [askOpen, setAskOpen] = useState(!!DEMO_ASK);
  const closeAsk = useCallback(() => setAskOpen(false), []);

  // Close mobile menu when clicking outside
  useEffect(() => {
    if (!showMobileMenu) return;
    const handler = (e) => {
      if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target))
        setShowMobileMenu(false);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [showMobileMenu]);

  const {
    transactions: rawTransactions, budgets, accounts: rawAccounts, debts: rawDebts, assets: rawAssets, loading, accountsConfirmed, loadIssue,
    addTransaction, updateTransaction, deleteTransaction, addTransfer,
    upsertBudget, deleteBudget,
    addAccount, updateAccount, deleteAccount,
    addDebt, updateDebt, deleteDebt, recordLoanReceipt,
    addAsset, updateAsset, updateAssetValue, withdrawFromAsset, deleteAsset,
    projects, addProject, updateProject, deleteProject,
    lends: rawLends, addLend, lendMore, updateLend, recordLendRepayment, writeOffLend, deleteLend,
    listDeletedTransactions, restoreTransaction, forgetDeletedTransaction,
    snapshots, saveSnapshot, copyBudgets,
  } = useFinanceData(currentUser?.uid);

  // ── Multi-currency: tag everything with its currency and its value in the base currency ──
  const { transactions, accounts, debts, assets, lends, missingRates } = useMemo(() => {
    const missing = new Set();
    const conv = (amount, cur) => {
      const v = toBase(amount || 0, cur);
      if (v === null) { missing.add(cur); return 0; }
      return v;
    };
    const accounts = rawAccounts.map(a => {
      const currency = a.currency || baseCurrency;
      return { ...a, currency, baseBalance: conv(a.balance, currency) };
    });
    const acctMap = Object.fromEntries(accounts.map(a => [a.id, a]));
    const debts = rawDebts.map(d => {
      const currency = d.currency || baseCurrency;
      return { ...d, currency, baseBalance: conv(d.currentBalance, currency) };
    });
    const assets = rawAssets.map(a => {
      const currency = a.currency || baseCurrency;
      return { ...a, currency, baseValue: conv(a.currentValue, currency) };
    });
    // Money lent: unpaid principal counts towards net worth while the loan is open
    const lends = rawLends.map(l => {
      const currency = l.currency || baseCurrency;
      const open = (l.status || 'active') === 'active';
      return { ...l, currency, baseOwed: open ? conv(Math.max(0, (l.principal || 0) - (l.repaid || 0)), currency) : 0 };
    });
    const transactions = rawTransactions.map(t => {
      const currency   = t.currency || acctMap[t.accountId]?.currency || baseCurrency;
      // Use the rate saved when the transaction was recorded, so past reports don't drift
      const baseAmount = t.baseCurrency === baseCurrency && typeof t.fxRate === 'number'
        ? t.amount * t.fxRate
        : conv(t.amount, currency);
      const extra = t.type === 'transfer'
        ? { toCurrency: t.toCurrency || acctMap[t.toAccountId]?.currency || currency, toAmount: t.toAmount ?? t.amount }
        : {};
      return { ...t, currency, baseAmount, ...extra };
    });
    return { transactions, accounts, debts, assets, lends, missingRates: [...missing] };
  }, [rawTransactions, rawAccounts, rawDebts, rawAssets, rawLends, baseCurrency, toBase]);

  // Option A: project (business) transactions move account balances but stay out of personal
  // budgets, spending figures and budget alerts
  const personalTransactions = useMemo(() => transactions.filter(isPersonal), [transactions]);

  // Records created before multi-currency have no currency; pin them to the current base
  // so changing the base currency later doesn't silently reinterpret their amounts.
  const stamped = useRef(new Set());
  useEffect(() => {
    if (loading || prefsLoading) return;
    const stamp = (list, update) => list.forEach(x => {
      if (x.currency || stamped.current.has(x.id)) return;
      stamped.current.add(x.id);
      update(x.id, { currency: baseCurrency });
    });
    stamp(rawAccounts, updateAccount);
    stamp(rawDebts,    updateDebt);
    stamp(rawAssets,   updateAsset);
  }, [loading, prefsLoading, rawAccounts, rawDebts, rawAssets, baseCurrency, updateAccount, updateDebt, updateAsset]);

  // Debts move to the paid-off history when nothing is owed (dated by the last repayment), and
  // come back to the active list if money is owed again (e.g. a repayment was edited or deleted)
  const debtStatusSync = useRef(new Set());
  useEffect(() => {
    if (loading || DEMO) return;
    for (const d of rawDebts) {
      const paid = isPaidOff(d);
      const key  = `${d.id}:${paid}`;
      if (debtStatusSync.current.has(key)) continue;
      if (paid && d.status !== 'paid') {
        debtStatusSync.current.add(key);
        const last = rawTransactions.filter(t => t.debtId === d.id).map(t => t.date).sort().pop();
        updateDebt(d.id, { status: 'paid', paidOffDate: last || new Date().toISOString().slice(0, 10) });
      } else if (!paid && d.status === 'paid') {
        debtStatusSync.current.add(key);
        updateDebt(d.id, { status: 'active', paidOffDate: null });
      }
    }
  }, [loading, rawDebts, rawTransactions, updateDebt]);

  // Keep this month's net worth snapshot current; past months stay as they closed. Reports can't
  // work out past balances, so only save figures that are complete and confirmed by the server.
  useEffect(() => {
    if (DEMO || loading || prefsLoading || !accountsConfirmed || loadIssue || !snapshots) return;
    if (missingRates.length || !accounts.length) return;
    const date  = isoDate(new Date());
    const month = date.slice(0, 7);
    const round = v => Math.round(v * 100) / 100;
    const p = netPosition({ accounts, assets, lends, debts });
    const figures = { netWorth: round(p.netWorth), cash: round(p.cash), investments: round(p.investments), lent: round(p.lent), debts: round(p.debts) };
    const saved = snapshots.find(s => s.id === month);
    if (saved?.baseCurrency === baseCurrency && Object.keys(figures).every(k => saved[k] === figures[k])) return;
    saveSnapshot(month, { ...figures, month, date, baseCurrency });
  }, [loading, prefsLoading, accountsConfirmed, loadIssue, snapshots, missingRates, accounts, assets, lends, debts, baseCurrency, saveSnapshot]);

  // ── Daily nudge ────────────────────────────────────────────────────────
  useEffect(() => {
    if (loading) return;
    if (sessionStorage.getItem(NUDGE_KEY)) return;
    if (!prefs.notifications?.billReminders) return;
    setShowNudge(!transactions.some(t => t.date === TODAY));
  }, [loading, transactions, prefs.notifications?.billReminders]);

  const dismissNudge = () => { sessionStorage.setItem(NUDGE_KEY, '1'); setShowNudge(false); };
  const recordNow    = () => { dismissNudge(); setActiveTab('transactions'); };

  // ── Auto-lock idle timer ───────────────────────────────────────────────
  useEffect(() => {
    if (!prefs.pinHash || prefs.autoLockTimeout === 0) return;

    if (prefs.autoLockTimeout === -1) {
      // Lock immediately when tab loses focus
      const handler = () => { if (document.hidden) setLocked(true); };
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    }

    // Lock after idle timeout
    let timer;
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setLocked(true), prefs.autoLockTimeout * 60 * 1000);
    };
    const events = ['mousemove','keydown','click','touchstart','scroll'];
    events.forEach(e => window.addEventListener(e, resetTimer, { passive: true }));
    resetTimer();
    return () => {
      clearTimeout(timer);
      events.forEach(e => window.removeEventListener(e, resetTimer));
    };
  }, [prefs.pinHash, prefs.autoLockTimeout, setLocked]);

  // ── On-device alerts when a transaction is recorded ──────────────────
  const addTransactionWithAlerts = async (tx) => {
    await addTransaction(tx);
    const n = prefs.notifications || {};
    const amt = typeof tx.fxRate === 'number' ? tx.amount * tx.fxRate : (toBase(tx.amount, tx.currency) ?? 0);

    if (n.largeTransaction && amt >= (n.largeTransactionThreshold || 500)) {
      notify('Large transaction recorded', `${tx.description}: ${fmt(amt)}`, `large-${tx.date}`);
    }
    if (n.budgetAlert && tx.type === 'expense' && !tx.projectId) {
      const month  = tx.date.slice(0, 7);
      const budget = budgets.find(b => b.month === month && (b.type || 'expense') === 'expense' && b.category === tx.category);
      if (budget) {
        const before = personalTransactions
          .filter(t => t.type === 'expense' && t.category === tx.category && t.date.startsWith(month))
          .reduce((s, t) => s + t.baseAmount, 0);
        const after = before + amt;
        if (before < budget.amount && after >= budget.amount) {
          notify(`Over budget: ${tx.category}`,
            `You've spent ${fmt(after)} of your ${fmt(budget.amount)} ${tx.category} budget.`, `budget-${tx.category}`);
        } else if (before < budget.amount * 0.8 && after >= budget.amount * 0.8) {
          notify(`${tx.category} budget 80% used`,
            `${fmt(budget.amount - after)} left of ${fmt(budget.amount)} this month.`, `budget-${tx.category}`);
        }
      }
    }
  };

  // ── Onboarding ─────────────────────────────────────────────────────────
  // Wait for the server to confirm there are no accounts: offline, an empty cache isn't proof of a new user
  const showOnboarding = !loading && accountsConfirmed && accounts.length === 0 && !sessionStorage.getItem(ONBOARD_SKIP_KEY);
  const handleOnboardingComplete = async (newAccounts) => {
    for (const acct of newAccounts) await addAccount(acct);
  };
  const handleOnboardingSkip = () => sessionStorage.setItem(ONBOARD_SKIP_KEY, '1');

  if (!currentUser) return <Auth />;

  // Show PIN lock if locked
  if (locked && prefs.pinHash) {
    return <PinLock pinHash={prefs.pinHash} onUnlock={() => setLocked(false)} />;
  }

  const initials = currentUser.displayName
    ? currentUser.displayName.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2)
    : currentUser.email[0].toUpperCase();

  const navTabs = TABS.map(tab => (
    <button key={tab.id}
      className={`nav-tab ${activeTab === tab.id ? 'active' : ''}`}
      onClick={() => setActiveTab(tab.id)}>
      <span className="tab-icon">{tab.icon}</span>
      <span className="tab-label">{tab.label}</span>
    </button>
  ));

  return (
    <div className="app">
      {/* Phones: the bottom tab bar lives outside the sticky header. A fixed bar nested inside a
          sticky one drifts up the screen on iPhone while scrolling. */}
      <nav className="header-nav mobile-only">{navTabs}</nav>
      <header className="app-header">
        <div className="header-brand">
          <BrandLogo className="brand-wordmark" />
        </div>

        <nav className="header-nav desktop-only">{navTabs}</nav>

        <div className="header-user">
          {!loading && !showOnboarding && (
            <button className={`header-icon-btn ask-btn${askOpen ? ' active' : ''}`} title="Ask about your accounts"
              aria-label="Ask about your accounts" aria-expanded={askOpen} onClick={() => setAskOpen(v => !v)}>
              <MessageCircle size={16} strokeWidth={1.6} className={askOpen ? 'ico-accent' : 'ico'} />
              <span className="ask-btn-label">Ask</span>
            </button>
          )}
          <div className="user-avatar" title={currentUser.displayName || currentUser.email}
            onClick={() => setActiveTab('settings')} style={{ cursor: 'pointer' }}>
            {initials}
          </div>
          <div className="user-info">
            <span className="user-name">{currentUser.displayName || 'User'}</span>
            <span className="user-email">{currentUser.email}</span>
          </div>

          {/* Desktop: individual buttons */}
          <button className="header-icon-btn desktop-only"
            title="Settings"
            onClick={() => setActiveTab('settings')}>
            <SettingsIcon size={16} strokeWidth={1.6} className={activeTab === 'settings' ? 'ico-accent' : 'ico'} />
          </button>
          <button className="logout-btn desktop-only" onClick={logout} title="Sign out">⏻</button>

          {/* Mobile: 3-dot dropdown */}
          <div className="mobile-menu-wrap mobile-only" ref={mobileMenuRef}>
            <button className="header-icon-btn" onClick={() => setShowMobileMenu(v => !v)} title="Menu">
              <MoreVertical size={20} strokeWidth={1.6} className="ico" />
            </button>
            {showMobileMenu && (
              <div className="mobile-dropdown">
                <button className="mobile-dropdown-item" onClick={() => { setActiveTab('settings'); setShowMobileMenu(false); }}>
                  <SettingsIcon size={15} strokeWidth={1.6} className="ico" />
                  <span>Settings</span>
                </button>
                <div className="mobile-dropdown-divider" />
                <button className="mobile-dropdown-item danger" onClick={() => { logout(); setShowMobileMenu(false); }}>
                  <LogOut size={15} strokeWidth={1.6} color="#f04545" />
                  <span>Sign out</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {showNudge && (
        <div className="nudge-banner">
          <span className="nudge-icon"><Bell size={15} strokeWidth={1.6} color="#f59e0b" /></span>
          <div className="nudge-text">
            <strong>No transactions recorded today.</strong>
            <span> Anything you'd like to add?</span>
          </div>
          <button className="nudge-cta" onClick={recordNow}>Record Now</button>
          <button className="nudge-dismiss" onClick={dismissNudge} title="Dismiss">✕</button>
        </div>
      )}

      {showInstallBanner && (
        <div className="nudge-banner install-banner">
          <span className="nudge-icon"><BrandLogo variant="icon" className="nudge-logo" /></span>
          <div className="nudge-text">
            <strong>Install MiAhorro</strong>
            <span>{install.canPrompt
              ? ' for quick access from your home screen.'
              : ' Tap Share, then "Add to Home Screen".'}</span>
          </div>
          {install.canPrompt && (
            <button className="nudge-cta" onClick={async () => { if (await install.promptInstall()) dismissInstall(); }}>Install</button>
          )}
          <button className="nudge-dismiss" onClick={dismissInstall} title="Dismiss">✕</button>
        </div>
      )}

      {loadIssue && (
        <div className="nudge-banner load-issue">
          <div className="nudge-text">
            {loadIssue.kind === 'error'
              ? <><strong>Couldn't load your {loadIssue.what}.</strong><span> Reason: {loadIssue.code}. Check your connection and try again.</span></>
              : <><strong>Still syncing your data…</strong><span> Your connection seems slow. Showing what's saved on this device.</span></>}
          </div>
          <button className="nudge-cta" onClick={() => window.location.reload()}>Retry</button>
        </div>
      )}

      <main className="app-main">
        {loading ? (
          <div className="data-loading">
            <div className="data-spinner" />
            <p>Loading your data…</p>
          </div>
        ) : showOnboarding ? (
          <OnboardingWizard
            onComplete={async (accts) => { await handleOnboardingComplete(accts); }}
            onSkip={handleOnboardingSkip}
          />
        ) : (
          <>
            {activeTab === 'dashboard' && (
              <Dashboard transactions={personalTransactions} allTransactions={transactions} budgets={budgets} lends={lends}
                accounts={accounts} debts={debts} assets={assets} missingRates={missingRates} />
            )}
            {activeTab === 'budget' && (
              <Budget budgets={budgets} transactions={personalTransactions}
                upsertBudget={upsertBudget} deleteBudget={deleteBudget} copyBudgets={copyBudgets} />
            )}
            {activeTab === 'transactions' && (
              <Transactions
                transactions={transactions} addTransaction={addTransactionWithAlerts}
                updateTransaction={updateTransaction} deleteTransaction={deleteTransaction}
                accounts={accounts} debts={debts} assets={assets} projects={projects}
                addTransfer={addTransfer} budgets={budgets}
              />
            )}
            {activeTab === 'accounts' && (
              <Accounts
                accounts={accounts} debts={debts} assets={assets} missingRates={missingRates}
                transactions={transactions}
                projects={projects} addProject={addProject} updateProject={updateProject} deleteProject={deleteProject}
                lends={lends} addLend={addLend} lendMore={lendMore} updateLend={updateLend} recordLendRepayment={recordLendRepayment}
                writeOffLend={writeOffLend} deleteLend={deleteLend}
                addAccount={addAccount} updateAccount={updateAccount} deleteAccount={deleteAccount}
                addDebt={addDebt} updateDebt={updateDebt} deleteDebt={deleteDebt} recordLoanReceipt={recordLoanReceipt}
                addAsset={addAsset} updateAsset={updateAsset} updateAssetValue={updateAssetValue}
                withdrawFromAsset={withdrawFromAsset} deleteAsset={deleteAsset} addTransfer={addTransfer}
              />
            )}
            {activeTab === 'reports' && (
              <Reports transactions={personalTransactions} allTransactions={transactions} budgets={budgets}
                accounts={accounts} debts={debts} assets={assets} lends={lends} missingRates={missingRates}
                snapshots={snapshots || []}
                userName={currentUser.displayName || currentUser.email} />
            )}
            {activeTab === 'settings' && (
              <Settings
                currentUser={currentUser} logout={logout}
                transactions={transactions} accounts={accounts}
                debts={debts} assets={assets}
                listDeletedTransactions={listDeletedTransactions} restoreTransaction={restoreTransaction}
                forgetDeletedTransaction={forgetDeletedTransaction}
                addTransaction={addTransaction}
              />
            )}
          </>
        )}
      </main>

      {!loading && !showOnboarding && (
        <Assistant open={askOpen} onClose={closeAsk} ask={DEMO_ASK}
          accounts={accounts} assets={assets} debts={debts} lends={lends}
          transactions={transactions} budgets={budgets} projects={projects} missingRates={missingRates} />
      )}
    </div>
  );
}

// ─── Root ──────────────────────────────────────────────────────────────────

function AuthedApp() {
  const { currentUser } = useAuth();
  return (
    <PreferencesProvider userId={currentUser?.uid}>
      <AppContent />
    </PreferencesProvider>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AuthedApp />
    </AuthProvider>
  );
}
