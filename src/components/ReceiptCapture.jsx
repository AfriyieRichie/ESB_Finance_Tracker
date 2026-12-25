import { useState, useRef } from 'react';
import { Camera, Upload, TriangleAlert } from 'lucide-react';
import { usePreferences, symbolFor } from '../contexts/PreferencesContext';
import { readReceipt, receiptProblem, MAX_RECEIPT_FILES } from '../receipts';
import { isoDate } from '../reports';

const round2 = (v) => Math.round(v * 100) / 100;

// Scan a receipt: pick a photo or PDF, have it read, check what was found, then log it.
// Amounts on a receipt in another currency are converted into the chosen account's currency.
export default function ReceiptCapture({ accounts, addTransaction, onClose }) {
  const { baseCurrency, convert, fmtCur, txFxMeta, effectiveCategories } = usePreferences();
  const [step,  setStep]  = useState('pick');   // pick | reading | review | saving
  const [error, setError] = useState('');
  const [rows,  setRows]  = useState([]);
  const cameraRef = useRef(null);
  const fileRef   = useRef(null);
  const today = isoDate(new Date());
  const touch = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

  const accountOf = (id) => accounts.find(a => a.id === id);
  // What a receipt amount comes to in an account's currency; null without an exchange rate
  const inAccount = (amount, currency, account) => {
    if (!account || account.currency === currency) return amount;
    const v = convert(amount, currency, account.currency);
    return v === null ? null : round2(v);
  };

  const handleFiles = async (list) => {
    const files = [...(list || [])].slice(0, MAX_RECEIPT_FILES);
    if (!files.length) return;
    setError('');
    setStep('reading');
    try {
      const result = await readReceipt(files, {
        today, baseCurrency,
        currencies: [...new Set(accounts.map(a => a.currency))],
        categories: { expense: effectiveCategories.expense.map(c => c.name), income: effectiveCategories.income.map(c => c.name) },
      });
      if (!result.readable || !result.transactions.length) {
        setError(result.problem || "I couldn't find a payment on that. Try a clearer photo, with the total in the picture.");
        setStep('pick');
        return;
      }
      setRows(result.transactions.map((t, id) => {
        const currency = t.currency || baseCurrency;
        const account = accounts.find(a => a.currency === currency && !a.heldForOthers) || accounts.find(a => a.currency === currency) || accounts[0];
        return {
          id, include: true, description: t.description, type: t.type, category: t.category, note: t.note,
          date: t.date || today, undated: !t.date,
          accountId: account.id, amount: String(inAccount(t.amount, currency, account) ?? t.amount),
          receiptAmount: t.amount, receiptCurrency: currency, splitTotal: t.splitTotal || null,
        };
      }));
      setStep('review');
    } catch (err) {
      setError(receiptProblem(err));
      setStep('pick');
    }
  };

  const update = (id, patch) => setRows(list => list.map(r => {
    if (r.id !== id) return r;
    const next = { ...r, ...patch };
    // Another account may be in another currency: work the amount out again from the receipt
    if (patch.accountId) next.amount = String(inAccount(r.receiptAmount, r.receiptCurrency, accountOf(patch.accountId)) ?? r.receiptAmount);
    if (patch.type && !effectiveCategories[patch.type].some(c => c.name === next.category)) {
      next.category = effectiveCategories[patch.type][0]?.name || '';
    }
    return next;
  }));

  const valid  = (r) => r.description.trim() && Number(r.amount) > 0 && r.date && r.accountId && r.category;
  const chosen = rows.filter(r => r.include);
  const canSave = chosen.length > 0 && chosen.every(valid);

  const save = async () => {
    setError('');
    setStep('saving');
    try {
      for (const r of chosen) {
        await addTransaction({
          description: r.description.trim(), amount: Number(r.amount), type: r.type, category: r.category,
          date: r.date, accountId: r.accountId, ...txFxMeta(accountOf(r.accountId).currency),
        });
        setRows(list => list.filter(x => x.id !== r.id));   // so a retry can't log it twice
      }
      onClose();
    } catch (err) {
      console.error('Saving scanned transactions failed:', err);
      setError("Some of these couldn't be saved. Check your connection and try again.");
      setStep('review');
    }
  };

  const busy = step === 'reading' || step === 'saving';
  const reset = () => { setRows([]); setError(''); setStep('pick'); };

  return (
    <div className="modal-overlay" onClick={() => { if (step === 'pick') onClose(); }}>
      <div className="modal modal-wide receipt-modal" role="dialog" aria-modal="true" aria-label="Scan a receipt" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{step === 'review' || step === 'saving' ? 'Check and save' : 'Scan a receipt'}</h3>
          <button type="button" className="modal-close" onClick={onClose} disabled={step === 'saving'} aria-label="Close">✕</button>
        </div>

        {error && <p className="receipt-error" role="alert"><TriangleAlert size={15} strokeWidth={1.8} />{error}</p>}

        {step === 'pick' && (accounts.length === 0 ? (
          <p className="receipt-lead">Add an account first, so there is somewhere to record the payment.</p>
        ) : (
          <>
            <p className="receipt-lead">
              Add a photo or PDF of a receipt, an invoice or a payment message. The payment on it is read for you,
              and you check it before anything is saved.
            </p>
            <div className="receipt-pick">
              {touch && (
                <button type="button" className="receipt-source" onClick={() => cameraRef.current?.click()}>
                  <Camera size={22} strokeWidth={1.6} />
                  <strong>Take a photo</strong>
                  <span>Use your camera</span>
                </button>
              )}
              <button type="button" className="receipt-source" onClick={() => fileRef.current?.click()}>
                <Upload size={22} strokeWidth={1.6} />
                <strong>Choose a file</strong>
                <span>Up to {MAX_RECEIPT_FILES} photos, or a PDF</span>
              </button>
            </div>
            <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden
              onChange={e => { handleFiles(e.target.files); e.target.value = ''; }} />
            <input ref={fileRef} type="file" accept="image/*,application/pdf" multiple hidden
              onChange={e => { handleFiles(e.target.files); e.target.value = ''; }} />
            <p className="receipt-privacy">
              The file is sent to Anthropic's Claude AI to be read. MiAhorro doesn't keep a copy of it.
            </p>
          </>
        ))}

        {step === 'reading' && (
          <div className="receipt-wait">
            <div className="data-spinner" />
            <p>Reading your receipt…</p>
            <span>This usually takes a few seconds.</span>
          </div>
        )}

        {(step === 'review' || step === 'saving') && (
          <>
            <p className="receipt-lead">
              {rows.length === 1 ? 'This is what was found.' : `${rows.length} payments were found.`} Correct anything that's wrong, then save.
            </p>
            <div className="receipt-rows">
              {rows.map(r => {
                const account = accountOf(r.accountId);
                const foreign = account && account.currency !== r.receiptCurrency;
                const noRate  = foreign && inAccount(r.receiptAmount, r.receiptCurrency, account) === null;
                const short   = account && r.type === 'expense' && r.include && Number(r.amount) > (account.balance || 0);
                return (
                  <fieldset key={r.id} className={`receipt-row${r.include ? '' : ' off'}`} disabled={step === 'saving'}>
                    <label className="receipt-include">
                      <input type="checkbox" checked={r.include} onChange={e => update(r.id, { include: e.target.checked })} />
                      <span>{r.include ? 'Will be saved' : 'Skipped'}</span>
                    </label>
                    <div className="form-group">
                      <label htmlFor={`rc-desc-${r.id}`}>Description</label>
                      <input id={`rc-desc-${r.id}`} type="text" value={r.description} maxLength={80}
                        onChange={e => update(r.id, { description: e.target.value })} />
                    </div>
                    <div className="form-row">
                      <div className="form-group">
                        <label htmlFor={`rc-amt-${r.id}`}>Amount ({symbolFor(account?.currency || baseCurrency)})</label>
                        <input id={`rc-amt-${r.id}`} type="number" inputMode="decimal" min="0" step="0.01" value={r.amount}
                          onChange={e => update(r.id, { amount: e.target.value })} />
                      </div>
                      <div className="form-group">
                        <label htmlFor={`rc-date-${r.id}`}>Date</label>
                        <input id={`rc-date-${r.id}`} type="date" value={r.date} max={today}
                          onChange={e => update(r.id, { date: e.target.value, undated: false })} />
                      </div>
                    </div>
                    <div className="form-row">
                      <div className="form-group">
                        <label htmlFor={`rc-type-${r.id}`}>Type</label>
                        <select id={`rc-type-${r.id}`} value={r.type} onChange={e => update(r.id, { type: e.target.value })}>
                          <option value="expense">Expense</option>
                          <option value="income">Income</option>
                        </select>
                      </div>
                      <div className="form-group">
                        <label htmlFor={`rc-cat-${r.id}`}>Category</label>
                        <select id={`rc-cat-${r.id}`} value={r.category} onChange={e => update(r.id, { category: e.target.value })}>
                          {effectiveCategories[r.type].map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                        </select>
                      </div>
                    </div>
                    <div className="form-group">
                      <label htmlFor={`rc-acct-${r.id}`}>{r.type === 'income' ? 'Paid into' : 'Paid from'}</label>
                      <select id={`rc-acct-${r.id}`} value={r.accountId} onChange={e => update(r.id, { accountId: e.target.value })}>
                        {accounts.map(a => <option key={a.id} value={a.id}>{a.name} ({fmtCur(a.balance || 0, a.currency)})</option>)}
                      </select>
                    </div>
                    {r.splitTotal && (
                      <p className="receipt-hint">One part of a {fmtCur(r.splitTotal, r.receiptCurrency)} receipt, split by category.</p>
                    )}
                    {foreign && !noRate && (
                      <p className="receipt-hint">The receipt shows {fmtCur(r.receiptAmount, r.receiptCurrency)}, converted to {account.currency} at today's rate. Change it if your bank charged a different amount.</p>
                    )}
                    {noRate && (
                      <p className="receipt-hint warn">The receipt is in {r.receiptCurrency} and there is no exchange rate for it. Enter the amount in {account.currency}.</p>
                    )}
                    {r.undated && <p className="receipt-hint">No date was found on the receipt, so today's date is used.</p>}
                    {r.note && <p className="receipt-hint warn">{r.note}</p>}
                    {short && <p className="receipt-hint warn">This is more than the {fmtCur(account.balance || 0, account.currency)} in {account.name}.</p>}
                  </fieldset>
                );
              })}
            </div>
            <div className="form-actions receipt-actions">
              <button type="button" className="btn-secondary" onClick={reset} disabled={busy}>Scan another</button>
              <button type="button" className="btn-primary" onClick={save} disabled={!canSave || busy}>
                {step === 'saving' ? 'Saving…' : chosen.length === 1 ? 'Save transaction' : `Save ${chosen.length} transactions`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
