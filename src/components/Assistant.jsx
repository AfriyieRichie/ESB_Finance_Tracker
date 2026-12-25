import { useState, useEffect, useMemo, useRef } from 'react';
import { MessageCircle, ArrowUp, Trash2, X } from 'lucide-react';
import { usePreferences, CURRENCIES } from '../contexts/PreferencesContext';
import { answerQuestion, starterQuestions } from '../assistant';
import { isoDate } from '../reports';

// "**£ 12.00**" in an answer marks the figure to emphasise
const rich = (text) => text.split('**').map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));

// One question and its answer, added to the conversation. `query` is kept so a short follow-up
// ("and in pounds?") can build on the question before it.
function exchange(chat, question, ctx) {
  const { query, ...answer } = answerQuestion(question, { ...ctx, today: isoDate(new Date()) }, chat.query);
  const id = chat.messages.length;
  return { query, messages: [...chat.messages, { id, from: 'me', text: question }, { id: id + 1, from: 'app', ...answer }] };
}

// Account enquiries: a chat panel that answers questions about the user's own figures.
// Answers are worked out on the device from the data already loaded (see ../assistant.js).
// `ask` (local demo mode only) opens with questions already asked, separated by "|".
export default function Assistant({ open, onClose, ask, accounts, assets, debts, lends, transactions, budgets, projects, missingRates }) {
  const { baseCurrency, convert, fmtCur, effectiveCategories, assetTypes, ratesDate } = usePreferences();
  const ctx = useMemo(() => ({
    accounts, assets, debts, lends, transactions, budgets, projects, missingRates,
    baseCurrency, convert, fmtCur, ratesDate, assetTypes,
    currencies: CURRENCIES, categories: effectiveCategories,
  }), [accounts, assets, debts, lends, transactions, budgets, projects, missingRates,
    baseCurrency, convert, fmtCur, ratesDate, assetTypes, effectiveCategories]);

  const [chat, setChat] = useState(() =>
    (ask || '').split('|').filter(s => s.trim()).reduce((c, question) => exchange(c, question.trim(), ctx), { messages: [], query: null }));
  const [input, setInput] = useState('');
  const panelRef = useRef(null);
  const listRef  = useRef(null);
  const inputRef = useRef(null);

  const send = (text) => {
    const question = text.trim();
    if (!question) return;
    setChat(c => exchange(c, question, ctx));
    setInput('');
  };

  // Keep the newest answer in view
  useEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [open, chat.messages.length]);

  useEffect(() => {
    if (!open) return;
    // On a phone, focusing would throw the keyboard up before anything has been read
    if (!window.matchMedia('(pointer: coarse)').matches) inputRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Phones: the panel fills the screen, so it has to shrink with the on-screen keyboard or the
  // question box ends up underneath it (iPhone doesn't resize fixed elements for the keyboard)
  useEffect(() => {
    const vv = window.visualViewport, panel = panelRef.current;
    if (!open || !vv || !panel) return;
    const fit = () => {
      panel.style.setProperty('--ask-height', `${vv.height}px`);
      panel.style.setProperty('--ask-top', `${vv.offsetTop}px`);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => { vv.removeEventListener('resize', fit); vv.removeEventListener('scroll', fit); };
  }, [open]);

  if (!open) return null;

  const { messages } = chat;
  const last = messages[messages.length - 1];
  const chips = messages.length ? (last.suggestions || []) : starterQuestions({ ...ctx, today: isoDate(new Date()) });

  return (
    <section className="ask-panel" ref={panelRef} role="dialog" aria-label="Ask about your accounts">
      <header className="ask-head">
        <span className="ask-head-icon"><MessageCircle size={17} strokeWidth={1.8} /></span>
        <div className="ask-head-text">
          <h3>Ask MiAhorro</h3>
          <p>Answers come from your own records</p>
        </div>
        {messages.length > 0 && (
          <button type="button" className="icon-btn" title="Clear conversation" aria-label="Clear conversation"
            onClick={() => setChat({ messages: [], query: null })}>
            <Trash2 size={14} strokeWidth={1.6} className="ico" />
          </button>
        )}
        <button type="button" className="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
          <X size={15} strokeWidth={1.8} className="ico" />
        </button>
      </header>

      <div className="ask-list" ref={listRef} aria-live="polite">
        {messages.length === 0 && (
          <div className="ask-intro">
            <p className="ask-intro-title">What would you like to know?</p>
            <p>Ask about a balance, your savings, what you owe or what you've spent. For example: "What is my total cash balance in my {baseCurrency} accounts?"</p>
          </div>
        )}
        {messages.map(m => (m.from === 'me' ? (
          <div key={m.id} className="ask-msg ask-msg--me">{m.text}</div>
        ) : (
          <div key={m.id} className="ask-msg ask-msg--app">
            <p>{rich(m.text)}</p>
            {m.rows.length > 0 && (
              <ul className="ask-rows">
                {m.rows.map((r, i) => (
                  <li key={i}>
                    <span className="ask-row-name">{r.label}{r.sub && <small>{r.sub}</small>}</span>
                    <span className={`ask-row-value${r.tone ? ` ${r.tone}` : ''}`}>{r.value}</span>
                  </li>
                ))}
              </ul>
            )}
            {m.notes.map((note, i) => <p key={i} className="ask-note">{note}</p>)}
          </div>
        )))}
        {chips.length > 0 && (
          <div className="ask-chips">
            {chips.map(c => <button key={c} type="button" className="ask-chip" onClick={() => send(c)}>{c}</button>)}
          </div>
        )}
      </div>

      <form className="ask-form" onSubmit={e => { e.preventDefault(); send(input); }}>
        <input ref={inputRef} type="text" value={input} onChange={e => setInput(e.target.value)}
          placeholder="Ask about your accounts…" aria-label="Your question" maxLength={200}
          autoComplete="off" enterKeyHint="send" />
        <button type="submit" className="ask-send" disabled={!input.trim()} aria-label="Ask" title="Ask">
          <ArrowUp size={17} strokeWidth={2.2} />
        </button>
      </form>
    </section>
  );
}
