// Account enquiries: answers plain-English questions ("what is my total cash balance in pounds
// accounts?") from the figures App already prepares (baseBalance / baseValue / baseAmount), so an
// answer always matches the Dashboard and Accounts pages. Everything is worked out on the device
// with fixed rules: the figures are exact, it works offline and nothing is sent anywhere. A
// question it can't place gets a list of what it can answer, never a guess.

import { netPosition, isoDate, fmtDay } from './reports';
import { lendOutstanding, lendPrincipalLeft, isLendOpen, isLendOverdue } from './lends';
import { projectStats, isPersonal } from './projects';
import { newestFirst } from './txOrder';

// ── Text helpers ─────────────────────────────────────────────────────────

// Lower-case, punctuation out, currency symbols set apart, padded with spaces so " word " tests work
const clean = (s) => ` ${String(s || '').toLowerCase()
  .replace(/[’'`]/g, '')
  .replace(/(\d),(?=\d{3}(\D|$))/g, '$1')
  .replace(/\.(?!\d)/g, ' ')
  .replace(/[^\p{L}\p{N}£$€₵₦%.&\s]/gu, ' ')
  .replace(/([£$€₵₦])/g, ' $1 ')
  .replace(/\s+/g, ' ')
  .trim()} `;
const esc     = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (q, w) => q.includes(` ${w} `) || q.includes(` ${w}s `);
const plural  = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const listOf  = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const sum     = (list, f) => list.reduce((s, x) => s + (f(x) || 0), 0);
const shortDay = (s) => new Date(`${s}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

// ── Currencies ───────────────────────────────────────────────────────────

// Everyday words for a currency, on top of its code and full name. A word shared by several
// currencies ("pounds", "dollars", "shillings") goes to one the user actually holds.
const CURRENCY_WORDS = {
  USD: ['dollar', 'us dollar', '$', 'usa', 'american'], EUR: ['euro', '€', 'european'],
  GBP: ['pound', 'sterling', 'pound sterling', 'quid', '£', 'uk', 'british', 'britain', 'england'],
  GHS: ['cedi', 'ghana cedi', 'ghc', '₵', 'ghana', 'ghanaian'], NGN: ['naira', '₦', 'nigeria', 'nigerian'],
  KES: ['shilling', 'ksh', 'kenya', 'kenyan'], ZAR: ['rand', 'south africa', 'south african'],
  XOF: ['cfa', 'franc', 'cfa franc'], XAF: ['cfa', 'fcfa', 'franc', 'cfa franc'], EGP: ['pound'], MAD: ['dirham'],
  UGX: ['shilling', 'ush'], TZS: ['shilling', 'tsh'], RWF: ['franc'], ETB: ['birr'],
  CAD: ['dollar'], AUD: ['dollar'], NZD: ['dollar'], CHF: ['franc'],
  SEK: ['krona', 'kronor'], NOK: ['krone', 'kroner'], DKK: ['krone', 'kroner'], PLN: ['zloty'], TRY: ['lira'],
  AED: ['dirham'], SAR: ['riyal'], INR: ['rupee'], PKR: ['rupee'], BDT: ['taka'], CNY: ['yuan', 'rmb', 'renminbi'],
  JPY: ['yen'], SGD: ['dollar'], MYR: ['ringgit'], PHP: ['peso'], IDR: ['rupiah'], BRL: ['real', 'reais'], MXN: ['peso'],
};
// Ordinary English words: only read as a currency when the user holds it
const NEEDS_USE = new Set(['try', 'mad', 'real']);
// How to name a currency in a suggested question
const CURRENCY_NOUN = { GHS: 'cedi', GBP: 'pound', USD: 'dollar', EUR: 'euro', NGN: 'naira', ZAR: 'rand' };
const curNoun = (code) => CURRENCY_NOUN[code] || code;

const currenciesInUse = (ctx) => new Set([ctx.baseCurrency,
  ...[...ctx.accounts, ...ctx.assets, ...ctx.debts, ...ctx.lends].map(x => x.currency)].filter(Boolean));

// Currency mentions in the order they appear: [{ code, at, len }]
function findCurrencies(q, ctx) {
  const inUse = currenciesInUse(ctx);
  const hits = [];
  for (const c of ctx.currencies) {
    const terms = new Set([c.code.toLowerCase(), clean(c.name).trim(), ...(CURRENCY_WORDS[c.code] || [])]);
    for (const term of terms) {
      if (NEEDS_USE.has(term) && !inUse.has(c.code)) continue;
      const re = new RegExp(`(?<= )${esc(term)}s?(?= )`, 'g');
      for (let m; (m = re.exec(q));) hits.push({ at: m.index, len: m[0].length, code: c.code });
    }
  }
  // Longest wording wins ("egyptian pound" over "pound"); the same wording can mean several
  const spans = [];
  hits.sort((a, b) => b.len - a.len || a.at - b.at);
  for (const h of hits) {
    const same = spans.find(s => s.at === h.at && s.len === h.len);
    if (same) { same.codes.push(h.code); continue; }
    if (spans.some(s => h.at < s.at + s.len && s.at < h.at + h.len)) continue;
    spans.push({ at: h.at, len: h.len, codes: [h.code] });
  }
  return spans.sort((a, b) => a.at - b.at)
    .map(s => ({ at: s.at, len: s.len, code: s.codes.find(c => inUse.has(c)) || s.codes[0] }));
}

// "pounds accounts" / "held in cedis" = only what's in that currency; "converted to" = everything,
// converted; otherwise decided by whether the user has anything in that currency
function currencyMode(q, span) {
  const before = q.slice(0, span.at), after = q.slice(span.at + span.len);
  if (/ (convert|converted|equivalent|in terms of|worth in|value in) /.test(q)) return 'convert';
  if (/^ (?:bank |cash |savings |current |denominated |based )?(accounts?|balances?|wallets?|savings|investments?|debts?|loans?) /.test(after)) return 'filter';
  if (/ (held|kept|sitting|stored|saved|denominated) in (my |the )?$/.test(before)) return 'filter';
  if (/ accounts? (in|of) $/.test(before)) return 'filter';
  return 'auto';
}

// A figure written next to a currency: "100 pounds", "£100", "2.5k cedis"
function findAmount(q, spans) {
  const scale = (n, unit) => Number(n) * ({ k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 }[unit] || 1);
  for (const s of spans) {
    const before = /(?: )(\d+(?:\.\d+)?) ?(k|m|thousand|million)? $/.exec(q.slice(0, s.at));
    if (before) return { value: scale(before[1], before[2]), code: s.code };
    const after = /^ (\d+(?:\.\d+)?) ?(k|m|thousand|million)?(?= )/.exec(q.slice(s.at + s.len));
    if (after) return { value: scale(after[1], after[2]), code: s.code };
  }
  const bare = / convert (\d+(?:\.\d+)?) ?(k|m|thousand|million)? /.exec(q);
  return bare ? { value: scale(bare[1], bare[2]), code: null } : null;
}

// ── Periods ──────────────────────────────────────────────────────────────

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = 'january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';
const NUMBER_WORDS = { a: 1, one: 1, two: 2, 'couple of': 2, three: 3, few: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };

const dateOf  = (s) => new Date(`${s}T00:00:00`);
const shift   = (s, days) => { const d = dateOf(s); d.setDate(d.getDate() + days); return isoDate(d); };
const monthOf = (y, m) => {
  const start = new Date(y, m, 1);
  return { start: isoDate(start), end: isoDate(new Date(y, m + 1, 0)), month: isoDate(start).slice(0, 7),
    name: start.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) };
};
const monthIndex = (word) => MONTHS.findIndex(m => m.startsWith(word.slice(0, 3)));

const dayCount = (a, b) => Math.round((dateOf(b) - dateOf(a)) / 86400000) + 1;
// The three calendar months before this one: the default span for an average
function lastFullMonths(today) {
  const d = dateOf(today);
  return { start: monthOf(d.getFullYear(), d.getMonth() - 3).start, end: monthOf(d.getFullYear(), d.getMonth() - 1).end,
    label: 'over the last three full months' };
}

export function thisMonth(today) {
  const d = dateOf(today);
  return { ...monthOf(d.getFullYear(), d.getMonth()), label: 'this month' };
}

// The period a question names, with where it was found; null if it names none.
// `label` reads after a verb: "You spent £10 <label>".
function findPeriod(q, today) {
  const now = dateOf(today), y = now.getFullYear(), m = now.getMonth();
  const at = (re) => { const x = re.exec(q); return x ? { x, span: { at: x.index, len: x[0].length - 1 } } : null; };
  let f;

  if ((f = at(/ (year to date|ytd|this year|the year so far|current year) /))) return { start: `${y}-01-01`, end: `${y}-12-31`, label: 'this year', ...f };
  if ((f = at(/ (all time|ever|overall|lifetime|since i started|to date) /))) return { start: '0000-01-01', end: '9999-12-31', label: 'in total', all: true, ...f };
  if ((f = at(/ today /)))     return { start: today, end: today, label: 'today', ...f };
  if ((f = at(/ yesterday /))) return { start: shift(today, -1), end: shift(today, -1), label: 'yesterday', ...f };

  const monday = shift(today, -((now.getDay() + 6) % 7));
  if ((f = at(/ (this|current) week /)))  return { start: monday, end: shift(monday, 6), label: 'this week', ...f };
  if ((f = at(/ (last|previous) week /))) return { start: shift(monday, -7), end: shift(monday, -1), label: 'last week', ...f };
  if ((f = at(/ (this|current) month /))) return { ...monthOf(y, m), label: 'this month', ...f };
  if ((f = at(/ (last|previous) month /))) return { ...monthOf(y, m - 1), label: 'last month', ...f };
  if ((f = at(/ (last|previous) year /))) return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31`, label: 'last year', ...f };
  const qStart = m - (m % 3);
  if ((f = at(/ (this|current) quarter /))) return { start: monthOf(y, qStart).start, end: monthOf(y, qStart + 2).end, label: 'this quarter', ...f };
  if ((f = at(/ (last|previous) quarter /))) return { start: monthOf(y, qStart - 3).start, end: monthOf(y, qStart - 1).end, label: 'last quarter', ...f };

  // Rolling: "last 7 days", "past three months", "past week"
  f = at(new RegExp(` (?:last|past|previous) (\\d+|${Object.keys(NUMBER_WORDS).join('|')}) (day|week|month|year)s? `))
   || at(/ past ()(day|week|month|year) /);
  if (f) {
    const n = Number(f.x[1]) || NUMBER_WORDS[f.x[1]] || 1, unit = f.x[2];
    const from = dateOf(today);
    if (unit === 'day')   from.setDate(from.getDate() - n);
    if (unit === 'week')  from.setDate(from.getDate() - n * 7);
    if (unit === 'month') from.setMonth(from.getMonth() - n);
    if (unit === 'year')  from.setFullYear(from.getFullYear() - n);
    return { start: shift(isoDate(from), 1), end: today, label: `in the last ${n === 1 ? unit : `${n} ${unit}s`}`, ...f };
  }

  // Named month: without a year it's the most recent one. "may" alone is usually the verb.
  const named = (x) => {
    const idx = monthIndex(x[1]);
    const year = x[2] ? Number(x[2]) : (idx > m ? y - 1 : y);
    return monthOf(year, idx);
  };
  if ((f = at(new RegExp(` since (${MONTH_RE}|may)(?: (20\\d\\d))? `)))) {
    const from = named(f.x);
    return { start: from.start, end: '9999-12-31', label: `since ${fmtDay(from.start)}`, ...f };
  }
  if ((f = at(/ since (20\d\d) /))) return { start: `${f.x[1]}-01-01`, end: '9999-12-31', label: `since ${f.x[1]}`, ...f };
  f = at(new RegExp(` (${MONTH_RE})(?: (20\\d\\d))? `)) || at(/ (?:in|for|during|of) (may)(?: (20\d\d))? /) || at(/ (may) (20\d\d) /);
  if (f) { const p = named(f.x); return { ...p, label: `in ${p.name}`, ...f }; }
  if ((f = at(/ (20\d\d) /))) return { start: `${f.x[1]}-01-01`, end: `${f.x[1]}-12-31`, label: `in ${f.x[1]}`, ...f };
  return null;
}

// ── Names: accounts, investments, debts, people, projects ───────────────

// Words too common to pick one record out by
const GENERIC = new Set(('account accounts bank banks the my our a an of and for in on to from at savings saving cash money mobile momo '
  + 'fund funds loan loans investment investments card pot wallet other others main new total all personal current business project').split(' '));
const distinctive = (name) => name.split(' ').filter(t => t.length >= 3 && !GENERIC.has(t));

// Records the question names: the whole name if it appears, otherwise a distinctive word from it.
// Returns [{ item, by }] where `by` is the wording that matched.
function matchNames(q, items) {
  const named = items.map(item => ({ item, name: clean(item.name).trim() })).filter(x => distinctive(x.name).length);
  const full = named.filter(x => q.includes(` ${x.name} `));
  if (full.length) {
    return full.filter(x => !full.some(o => o !== x && o.name.length > x.name.length && o.name.includes(x.name)))
      .map(x => ({ item: x.item, by: x.name, whole: true }));
  }
  return named.flatMap(x => {
    const by = distinctive(x.name).find(t => hasWord(q, t));
    return by ? [{ item: x.item, by }] : [];
  });
}

const ACCOUNT_TYPE_LABEL = { bank: 'Bank account', momo: 'Mobile money', cash: 'Cash', other: 'Other' };
const ACCOUNT_TYPE_NOUN  = { bank: 'bank', momo: 'mobile money', cash: 'cash-in-hand' };

function findAccountType(q) {
  if (/ (momo|mobile money|mobile wallets?) /.test(q)) return 'momo';
  if (/ cash (in|on|at) hand | physical cash | hard cash | cash account | in cash /.test(q)) return 'cash';
  if (/ banks? /.test(q)) return 'bank';
  return null;
}

const ASSET_TYPE_WORDS = {
  tbill: ['treasury bill', 't bill', 'tbill', 'treasury'], fixed: ['fixed deposit'], susu: ['susu', 'group saving'],
  property: ['property', 'properties', 'land', 'real estate'], crypto: ['crypto', 'cryptocurrency', 'bitcoin'],
  stocks: ['stock', 'share', 'equities'], mutualfund: ['mutual fund'],
};
function findAssetType(q, ctx) {
  return ctx.assetTypes.find(t => t.id !== 'other'
    && [clean(t.label).trim(), ...(ASSET_TYPE_WORDS[t.id] || [])].some(w => hasWord(q, w))) || null;
}

// ── Categories ───────────────────────────────────────────────────────────

const CATEGORY_GENERIC = new Set('other others fund funds personal cost costs income payments payment and'.split(' '));
// Looser wording, tried only when nothing was recorded under the word itself
const CATEGORY_HINTS = {
  'Housing': ['rent', 'mortgage', 'house'], 'Food & Dining': ['groceries', 'grocery', 'restaurant', 'eating out', 'meal'],
  'Transportation': ['fuel', 'petrol', 'taxi', 'bus', 'fare', 'travel'], 'Healthcare': ['medical', 'medicine', 'hospital', 'pharmacy', 'doctor'],
  'Shopping': ['clothes', 'clothing'], 'Utilities': ['bill', 'electricity', 'water', 'internet', 'light'],
  'Education': ['school', 'tuition', 'fees', 'book', 'course'], 'Tithe & Giving': ['offering', 'charity', 'donation', 'church'],
  'Entertainment': ['fun', 'movie', 'cinema'], 'Salary': ['wages', 'paycheck', 'pay'],
};

function categoryList(ctx, types) {
  const seen = new Map();
  Object.entries(ctx.categories || {}).forEach(([type, list]) =>
    list.forEach(c => seen.set(`${type}|${c.name}`, { name: c.name, type: type.replace('business-', '') })));
  ctx.transactions.forEach(t => {
    if (['income', 'expense', 'savings'].includes(t.type) && t.category) seen.set(`${t.type}|${t.category}`, { name: t.category, type: t.type });
  });
  const all = [...new Map([...seen.values()].map(c => [`${c.type}|${c.name}`, c])).values()];
  return types ? all.filter(c => types.includes(c.type)) : all;
}

// { name, type, hint } for the category a question names. `hint` marks a loose match.
function findCategory(q, ctx, types) {
  const words = q.trim().split(' ');
  let best = null;
  for (const c of categoryList(ctx, types)) {
    const name = clean(c.name).trim();
    let score = 0, word = name;
    if (q.includes(` ${name} `)) score = 4;
    else {
      const tokens = name.split(' ').filter(t => t.length >= 4 && !CATEGORY_GENERIC.has(t));
      const near = (t) => words.find(w => w === t || w === `${t}s` || (w.length >= 6 && t.length >= 6 && w.slice(0, 6) === t.slice(0, 6)));
      const hint = (CATEGORY_HINTS[c.name] || []).find(h => hasWord(q, h));
      word = tokens.map(near).find(Boolean) || hint;
      score = !word ? 0 : word === hint ? 1 : 3;
    }
    if (score > (best?.score || 0)) best = { ...c, score, word };
  }
  return best && { name: best.name, type: best.type, hint: best.score === 1, word: best.word };
}

// What follows "on / at / for / from" once everything already understood is blanked out: a word
// to look for in transaction descriptions ("how much did I spend on netflix")
const TERM_STOP = new Set(('my the a an all total altogether so far me i did do have has was were is are this that it please now yet '
  + 'currently overall and in to of things stuff everything anything transactions transaction spending expenses account accounts').split(' '));
// Words that carry no meaning of their own in a follow-up ("and what about in pounds?")
const FILLER = new Set(('what whats about and how in for the my of on at is are was were it that this those then also same much many to from me i '
  + 'do did does have has had account accounts total please now show give tell just only with into converted convert but or again so far '
  + 'ok okay one ones them all altogether there').split(' '));
// A word in a question that is neither everyday filler nor something the rules act on means part
// of the question went unanswered ("average", "liquid" before it was added). The answer says so,
// so that a different question is never answered as if it were the one asked.
const EVERYDAY = new Set(('a an the my our your i me we you it its is are was were be been being am do does did done have has had having will would '
  + 'can could should shall may might must of in on at to from for with by about as into onto over under up down out off than then that this these '
  + 'those there here what whats which who whom whose when where why how much many more very just only also and or but so if not no yes please kindly '
  + 'thanks thank hi hello hey tell show give list display know see check find get got want need like let lets us right now currently actually really '
  + 'exactly total totals overall altogether combined together all every each any some both whole entire per far across between among within inside '
  + 'still yet ever again too well ok okay one ones them they their across lot lots bit thing things stuff im ive id whatre hows thats come comes came '
  + 'stand stands look looks looking doing going gone went goes put sit sits whether able soon next').split(' '));
const ACTED_ON = new RegExp('^(' + ('balanc cash money account bank momo mobile wallet fund avail liquid illiquid access sav invest asset portfolio bill tbill '
  + 'treasur fixed deposit susu stock share crypto bitcoin mutual propert land estate equit owe owing debt loan borrow liabilit repa lent lend receivable debtor net worth '
  + 'networth budget left remain spen expens expenditure outgoing paid pay bought buy cost income earn made make receiv salar wage transaction recent latest '
  + 'histor activit last bigg larg high top main low small least most rich categor breakdown break rate exchange convert conversion equivalent project business '
  + 'unit tied locked matur purchas payment gain hand physical hard position financial quick instant easy easily short notice immediate straight away readily '
  + 'hold held kept sitting stored denominated value valued amount sum term other people someone mine holding accessible lifetime overall '
  + 'averag avg typical usual normal month week day dail everything summar overview snapshot financ profit return perform grow grew best worst wealth own '
  + 'contribut surplus deficit shortfall leftover flow due plus including means valuable less minus subtract deduct after').split(' ').join('|') + ')');
const blank = (s, spans) => spans.filter(Boolean).reduce((out, { at, len }) => out.slice(0, at) + ' '.repeat(len) + out.slice(at + len), s);
function findTerm(q, spans) {
  const m = / (?:on|at|for|from) (.+)$/.exec(blank(q, spans));
  if (!m) return null;
  const words = m[1].trim().split(/\s+/).filter(w => !TERM_STOP.has(w));
  return words.length && words.length <= 4 ? words.join(' ') : null;
}

// ── Understanding a question ─────────────────────────────────────────────

const FLOW_TYPES = { spend: ['expense'], income: ['income'], saved: ['savings'] };

function detectIntent(q, f) {
  const t = (re) => re.test(q);
  if (t(/^ (help|hi|hello|hey|hiya|good (morning|afternoon|evening)) | what can (you|i) | how does this work | what do you (do|know) /)) return 'help';
  const aboutHoldings = !f.amount && !t(/ rates? /)
    && t(/ (savings?|balances?|accounts?|invest\w*|cash|money|deposits?|debts?|loans?|net ?worth|assets?|portfolio|owe) /);
  if (f.currencies.length && t(/ (exchange rates?|rates?|convert|conversion) /) && !t(/ (interest|savings?) rates? /) && !aboutHoldings) return 'fx';
  if (f.amount && !t(/ (spen[dt]|spending|budget|owe|owes|debt|save|saved|earn|earned|receive|received|paid|have|got) /)) return 'fx';
  if (t(/ net ?worth | am i worth | my worth | total worth | financial position | overall position | (summary|overview|snapshot) | my finances | how am i doing /)) return 'networth';
  if (t(/ held for (others|someone|other people) | holding for | not (really )?mine /)) return 'held';
  if (t(/ (liquid|liquidity|illiquid|readily available|immediately available|easily accessible|accessible|short notice|(quick|instant|easy) access|tied up|locked (up|in|away)) /)
    || t(/ can i (access|get|withdraw|raise|lay my hands on|get my hands on) /)) return 'liquid';
  // Several kinds of money named in one question ("cash, savings and investments, and money lent")
  // are added together, not answered for whichever happens to be recognised first
  const naming = !f.accounts.length && !f.assets.length && !f.debts.length && !f.lends.length;
  const kinds = {
    cash: t(/ (cash|banks?|momo|mobile money|wallets?) /) || (t(/ accounts? /) && !t(/ (savings?|investment|deposit) accounts? /)),
    held: t(/ (savings?|invest\w*|assets?|portfolio|t ?bills?|treasury|fixed deposits?|susu|stocks?|shares?|crypto\w*|bitcoin|mutual funds?|propert(y|ies)) /),
    lent: t(/ (lent|lend|lending|owed to me|owes? me|owing me|receivables?) /),
    debts: t(/ (debts?|owe|borrowed|liabilit\w*) /),
  };
  const owned = ['cash', 'held', 'lent'].filter(k => kinds[k]);
  if (naming && owned.length >= 2 && t(/ (and|plus|including|with|across|both|together|&) /)
    && !t(/ (spen[dt]|spending|paid|pay|bought|earn|earned|received?|income|profits?|gains?|gained|returns?|perform\w*|matur\w*|rates?|budgets?) /)) {
    f.groups = [...owned, ...(kinds.debts ? ['debts'] : [])];
    return 'everything';
  }
  if (t(/ projects? /) || f.projects.some(p => p.whole)) return 'project';
  if (t(/ (budgets?|budgeted) /)) return 'budget';
  if (t(/ (owes? me|owed to me|owing me|am i owed|i am owed|im owed|lent|lend|lending|receivables?|who owes|debtors?) /)) return 'lends';
  const investing = t(/ (savings?|invest\w*|assets?|portfolio|t ?bills?|treasury|fixed deposits?|susu|stocks?|shares?|crypto\w*|bitcoin|mutual funds?|propert(y|ies)|land) /)
    || f.assets.length > 0 || !!f.assetType;
  // How investments have done, or when they mature, is about what's held, not about income
  if (investing && t(/ (profits?|gains?|gained|returns?|perform\w*|growth|grown|grew|doing|matur\w*) /)) return 'savings';
  if (t(/ where (did|does|has|is) (all )?(of )?my money (go|gone|going|went) /)) return 'top';
  if (t(/ (biggest|largest|highest|most|top|main) /) && t(/ (expenses?|spen[dt]|spending|purchases?|categor\w*|costs?|payments?) /)) return 'top';
  if (f.debts.length && t(/ (paid|repaid|repay|pay|paying) /)) return 'debts';
  if (t(/ (was|got|get|been|being) paid /)) return 'income';
  const spending = t(/ (spen[dt]|spending|expenses?|expenditure|outgoings?|paid|pay|bought|costs?) /);
  const earning  = t(/ (income|earn|earned|earnings?|made|make|receive|received|inflows?|salary|wages) /);
  // Money in against money out
  if ((spending && earning) || t(/ (left ?over|surplus|deficit|shortfall|cash ?flow|within my means) /)) return 'cashflow';
  if (spending) return 'spend';
  if (earning) return 'income';
  const holding = t(/ (worth|value|valued|balances?|hold|holding|held|have|got) /);
  if (t(/ (did|do|could|can) i (save|invest) | (put|set) aside | savings? rate /)) return 'saved';
  if (t(/ (saved|invested) /)) return f.period && !f.period.all ? 'saved' : 'savings';
  if (t(/ (owe|owing|debts?|loans?|borrowed|borrow|borrowing|liabilit\w*|repaid|repay|repayments?) /)) return 'debts';
  if (t(/ (transactions?|recent|recently|latest|history|activity) | last (thing|purchase|payment|expense) /)) return 'recent';
  // Cash and investments asked about together
  const cashWords = t(/ (balances?|cash|accounts?|banks?|momo|mobile money|wallets?) /) || f.accounts.length > 0;
  if (t(/ (everything|altogether|all together|all my money|in all|all i (have|own)|total wealth|combined) /)
    || (investing && cashWords && !f.assets.length && t(/ (and|plus|with|including) /))) return 'everything';
  if (investing) return f.period && !f.period.all && !holding ? 'saved' : 'savings';
  if (f.debts.length) return 'debts';
  if (t(/ (balances?|cash|money|accounts?|banks?|momo|mobile money|wallets?|funds|have|got|hold|holding|available|liquid) /)
    || f.accounts.length || f.accountType) return 'cash';
  if (f.lends.length) return 'lends';
  return null;
}

export function parseQuestion(question, ctx) {
  const q = clean(question);
  const spans = findCurrencies(q, ctx);
  const codes = [...new Set(spans.map(s => s.code))];
  const period = findPeriod(q, ctx.today);
  const names = (list) => matchNames(q, list);
  const f = {
    currencies: codes, amount: findAmount(q, spans), period,
    accounts: names(ctx.accounts), assets: names(ctx.assets), debts: names(ctx.debts),
    lends: names(ctx.lends), projects: names(ctx.projects),
    accountType: findAccountType(q), assetType: findAssetType(q, ctx),
  };
  // "my fixed deposits" means the kind, not the one investment with "Fixed" in its name
  const kindWords = new Set(ctx.assetTypes.flatMap(t => [clean(t.label).trim(), ...(ASSET_TYPE_WORDS[t.id] || [])])
    .flatMap(w => w.split(' ')).flatMap(w => [w, w.replace(/s$/, '')]));
  f.assets = f.assets.filter(m => m.whole || !kindWords.has(m.by));
  const intent = detectIntent(q, f);
  const flow = FLOW_TYPES[intent];

  // Two currencies in one question ("my pounds savings in cedis"): one says which money is meant,
  // the other what to show it in. The one after "in / to / into" is the one to show it in.
  let subject = spans[0] || null, target = null;
  if (codes.length > 1) {
    const shownIn = [...spans].reverse().find(s => / (in|to|into) $/.test(q.slice(0, s.at))) || spans[spans.length - 1];
    subject = spans.find(s => s.code !== shownIn.code);
    target = shownIn.code;
  }

  // In a spending question an account only counts when the wording points at it ("from Monzo"),
  // so "spent on tithe" isn't read as the "Tithe pot" account
  const pointed = (m, raw) => new RegExp(` (from|in|into|with|using|via|through|out of|by) (my |the |our )?(\\w+ )?${raw ? m.by : esc(m.by)}`).test(q);
  const accounts = flow ? f.accounts.filter(pointed) : f.accounts;
  const typeWords = { momo: 'momo|mobile money|mobile wallet', bank: 'bank', cash: 'cash' }[f.accountType];
  const accountType = flow && !pointed({ by: `(${typeWords})` }, true) ? null : f.accountType;

  const category = findCategory(q, ctx, flow || (!intent || intent === 'budget' ? null : []));
  const where = (text) => { const i = q.indexOf(` ${text}`); return i < 0 ? null : { at: i + 1, len: text.length }; };
  const typeAt = accountType ? new RegExp(` (${typeWords})s? `).exec(q) : null;
  const known = [...spans, period?.span, ...accounts.map(m => where(m.by)), typeAt && { at: typeAt.index + 1, len: typeAt[0].length - 2 }];
  const term = (flow || !intent) && !(category && !category.hint) ? findTerm(q, known) : null;
  // What a follow-up says beyond the things understood above; anything left means it's a new question
  const understood = [...known, category && where(category.word),
    ...[...f.assets, ...f.debts, ...f.lends].map(m => where(m.by))];
  const leftover = blank(q, understood).trim().split(/\s+/).filter(w => w && !FILLER.has(w) && !FILLER.has(w.replace(/s$/, '')));
  // Words nothing above made use of (names of matched records and a searched-for payee don't count)
  const named = new Set([...f.accounts, ...f.assets, ...f.debts, ...f.lends, ...f.projects].flatMap(m => clean(m.item.name).trim().split(' '))
    .concat(term ? term.split(' ') : [], f.assetType ? clean(f.assetType.label).trim().split(' ') : []));
  const unused = !intent || intent === 'help' ? [] : [...new Set(blank(q, understood).trim().split(/\s+/)
    .filter(w => w.length >= 3 && !/\d/.test(w) && !EVERYDAY.has(w) && !ACTED_ON.test(w) && !named.has(w) && !named.has(w.replace(/s$/, ''))))];

  return {
    intent, text: q,
    currency: subject?.code || null, currency2: target,
    curMode: target ? 'filter' : subject ? currencyMode(q, subject) : 'auto',
    amount: f.amount, period: period && { ...period, x: undefined, span: undefined },
    accounts: accounts.map(m => m.item), accountType,
    assets: f.assets.map(m => m.item), assetType: f.assetType,
    debts: f.debts.map(m => m.item), lends: f.lends.map(m => m.item), projects: f.projects.map(m => m.item),
    category, term, leftover, unused, groups: f.groups || null,
    flags: {
      most:  / (most|highest|biggest|largest|richest|best) /.test(q),
      least: / (least|lowest|smallest|worst) /.test(q),
      gain:  / (profits?|gains?|gained|returns?|perform\w*|growth|grown|grew|doing) /.test(q),
      cost:  / (put in|put into|paid in|paid into|contributed|invested) /.test(q),
      maturity: / matur\w* /.test(q),
      // "a month", "weekly", "on average": the unit an average is wanted in
      per: (/ (?:per|a|each|every) (month|week|day) /.exec(q) || [])[1]
        || ({ monthly: 'month', weekly: 'week', daily: 'day' })[(/ (monthly|weekly|daily) /.exec(q) || [])[1]]
        || (/ (average|avg|typical|typically|usual|usually|normally) /.test(q) ? 'month' : null),
      count: / how many /.test(q),
      byCategory: / (categor\w*|where|most on|breakdown|break down) /.test(q),
      savingsAccounts: / savings? accounts? /.test(q),
    },
  };
}

// A short follow-up ("and in pounds?", "what about last month?") reuses the last question
function followUp(prev, q, ctx) {
  const has = q.currency || q.period || q.category || q.accounts.length || q.assets.length || q.debts.length
    || q.lends.length || q.accountType || q.assetType || q.term;
  if (!has) {
    // "what about netflix?" after a spending question: a payee, if any transaction mentions it
    const words = q.leftover;
    const term = words.join(' ');
    const known = FLOW_TYPES[prev.intent] && words.length && words.length <= 3
      && ctx.transactions.some(t => clean(t.description).includes(term));
    return known ? { ...prev, term, category: null } : null;
  }
  if (q.leftover.length) return null;
  const pick = (a, b) => (a.length ? a : b);
  const named = q.accounts.length || q.assets.length || q.accountType || q.assetType;
  return {
    ...prev,
    ...(prev.currency2 && q.currency && !q.currency2
      ? { currency: prev.currency, currency2: q.currency === prev.currency ? null : q.currency, curMode: 'filter' }
      : { currency: q.currency || prev.currency, currency2: q.currency2 || prev.currency2,
        curMode: q.currency && q.curMode !== 'auto' ? q.curMode : prev.curMode }),
    period: q.period || prev.period,
    category: q.category || (q.term ? null : prev.category),
    term: q.term || (q.category ? null : prev.term),
    accounts: named ? q.accounts : prev.accounts, accountType: named ? q.accountType : prev.accountType,
    assets: named ? q.assets : prev.assets, assetType: named ? q.assetType : prev.assetType,
    debts: pick(q.debts, prev.debts), lends: pick(q.lends, prev.lends),
  };
}

// ── Adding up ────────────────────────────────────────────────────────────

const reply = (text, extra = {}) => ({ text, rows: [], notes: [], suggestions: [], ...extra });

// Totals a list of { amount, currency, base } the way the question asks:
//   filter  = only what's in the named currency, at its exact amount
//   convert = everything, converted into the named currency
//   single  = everything is in one currency already      mixed = base-currency total
// `val(item)` gives an item's value in the result's currency.
function tally(items, q, ctx) {
  const { baseCurrency, convert } = ctx;
  const cur = q.currency;
  const baseTotal = sum(items, i => i.base);
  const codes = [...new Set(items.map(i => i.currency))];
  if (cur) {
    const inCur = items.filter(i => i.currency === cur);
    if (q.curMode === 'filter' || (q.curMode === 'auto' && inCur.length)) {
      const total = sum(inCur, i => i.amount);
      // "...in cedis": the same total, shown in a second currency as well
      const shown = q.currency2 && q.currency2 !== cur && inCur.length ? convert(total, cur, q.currency2) : undefined;
      if (shown === null) return { kind: 'filter', code: q.currency2, items: inCur, total: null };
      return { kind: 'filter', code: cur, items: inCur, total, val: i => i.amount,
        others: items.length - inCur.length, allConverted: convert(baseTotal, baseCurrency, cur),
        also: shown === undefined ? null : { code: q.currency2, total: shown } };
    }
    return { kind: 'convert', code: cur, items, total: convert(baseTotal, baseCurrency, cur),
      val: i => convert(i.base, baseCurrency, cur) ?? 0, noneHeld: q.curMode === 'auto' && cur !== baseCurrency };
  }
  if (codes.length === 1) return { kind: 'single', code: codes[0], items, total: sum(items, i => i.amount), val: i => i.amount };
  return { kind: 'mixed', code: baseCurrency, items, total: baseTotal, val: i => i.base };
}

// Adds the second currency a question asked for: "..., which is about GH₵ 9,300.00 at today's rate."
const alsoIn = (text, r, ctx) => (r.also
  ? `${text.replace(/\.$/, '')}, which is about **${ctx.fmtCur(r.also.total, r.also.code)}** at today's rate.` : text);

// Notes that apply to any total: its value in the base currency, and amounts left out for want of a rate
function moneyNotes(r, ctx) {
  const { baseCurrency, convert, fmtCur, missingRates = [] } = ctx;
  const notes = [];
  if (r.kind !== 'convert' && r.code !== baseCurrency && r.items.length && r.also?.code !== baseCurrency) {
    const inBase = convert(r.total, r.code, baseCurrency);
    if (inBase !== null) notes.push(`About ${fmtCur(inBase, baseCurrency)} at today's rate.`);
  }
  if (r.kind === 'mixed' || r.kind === 'convert') {
    const missing = [...new Set(r.items.map(i => i.currency))].filter(c => missingRates.includes(c));
    if (missing.length) notes.push(`No exchange rate for ${listOf(missing)}, so those amounts are left out. Set one in Settings → Exchange Rates.`);
  }
  return notes;
}

// One line per item, largest first; a long list ends with the rest added together
function moneyRows(r, ctx, max = 8) {
  const { fmtCur } = ctx;
  const sorted = [...r.items].sort((a, b) => r.val(b) - r.val(a));
  const row = (i) => ({
    label: i.label,
    sub: [i.sub, i.currency !== r.code ? `≈ ${fmtCur(r.val(i), r.code)}` : null].filter(Boolean).join(' · '),
    value: fmtCur(i.amount, i.currency), tone: i.tone,
  });
  if (sorted.length <= max) return sorted.map(row);
  const rest = sorted.slice(max - 1);
  return [...sorted.slice(0, max - 1).map(row),
    { label: `${rest.length} more`, sub: '', value: fmtCur(sum(rest, r.val), r.code) }];
}

const noRate = (code) => reply(`I don't have an exchange rate for ${code}, so I can't convert into it. You can set one in Settings → Exchange Rates.`);

// ── Answers ──────────────────────────────────────────────────────────────

function answerCash(q, ctx) {
  const { accounts, fmtCur, baseCurrency } = ctx;
  if (!accounts.length) return reply("You haven't added any accounts yet. Add one on the Accounts page and I can answer questions about it.");

  const named = q.accounts.length > 0;
  let pool = named ? q.accounts : accounts.filter(a => !a.heldForOthers);
  let kindWord = '';
  if (!named && q.accountType) {
    const ofType = pool.filter(a => a.type === q.accountType);
    if (!ofType.length) return reply(`You don't have any ${ACCOUNT_TYPE_NOUN[q.accountType]} accounts.`);
    pool = ofType;
    kindWord = `${ACCOUNT_TYPE_NOUN[q.accountType]} `;
  }
  const r = tally(pool.map(a => ({
    label: a.name, amount: a.balance || 0, currency: a.currency, base: a.baseBalance || 0,
    sub: [ACCOUNT_TYPE_LABEL[a.type] || 'Account', a.heldForOthers ? 'held for others' : null].filter(Boolean).join(' · '),
  })), q, ctx);
  if (r.total === null) return noRate(r.code);

  const n = r.items.length;
  const total = `**${fmtCur(r.total, r.code)}**`;
  let text;
  if (r.kind === 'filter' && !n) {
    text = `You don't have any ${r.code} ${kindWord}accounts.`;
  } else if (named && n === 1) {
    const a = r.items[0];
    text = r.kind === 'convert' && a.currency !== r.code
      ? `**${a.label}** holds ${fmtCur(a.amount, a.currency)}, about ${total} at today's rate.`
      : `**${a.label}** has ${total}.`;
  } else if ((q.flags.most || q.flags.least) && n > 1) {
    const ranked = [...r.items].sort((a, b) => b.base - a.base);
    const pick = q.flags.least ? ranked[ranked.length - 1] : ranked[0];
    text = `**${pick.label}** has the ${q.flags.least ? 'least' : 'most'}: **${fmtCur(pick.amount, pick.currency)}**.`;
  } else if (r.kind === 'filter') {
    text = `You have ${total} in your ${n === 1 ? '' : `${n} `}${r.code} ${kindWord}account${n === 1 ? '' : 's'}.`;
  } else if (r.kind === 'convert') {
    text = r.noneHeld
      ? `You don't have any ${r.code} ${kindWord}accounts. Converted into ${r.code}, your ${kindWord || 'cash '}balances come to about ${total}.`
      : `Converted into ${r.code}, your ${kindWord || 'cash '}balances come to about ${total}.`;
  } else {
    text = `You have ${total} across ${plural(n, `${kindWord}account`)}${r.kind === 'mixed' ? `, in ${baseCurrency} at today's rates` : ''}.`;
  }

  const notes = moneyNotes(r, ctx);
  if (r.kind === 'filter' && q.curMode === 'auto' && !r.also && r.others > 0 && r.allConverted !== null) {
    notes.push(`All your ${kindWord || 'cash '}balances converted into ${r.code} would be about ${fmtCur(r.allConverted, r.code)}.`);
  }
  if (!named) {
    const held = accounts.filter(a => a.heldForOthers && (!q.accountType || a.type === q.accountType)
      && (r.kind !== 'filter' || a.currency === r.code));
    if (held.length) {
      const amounts = Object.entries(held.reduce((m, a) => ({ ...m, [a.currency]: (m[a.currency] || 0) + (a.balance || 0) }), {}));
      notes.push(`Not counted: ${listOf(amounts.map(([c, v]) => fmtCur(v, c)))} held for others (${listOf(held.map(a => a.name))}).`);
    }
  }
  return reply(alsoIn(text, r, ctx), {
    rows: n > 1 || (!named && n === 1) ? moneyRows(r, ctx) : [], notes,
    suggestions: ['What about my savings?', "What's my net worth?", 'How much did I spend this month?'],
  });
}

function answerSavings(q, ctx) {
  const { accounts, assets, assetTypes, fmtCur } = ctx;
  const typeLabel = (id) => assetTypes.find(t => t.id === id)?.label || 'Investment';
  const named = q.assets.length > 0;
  let held = named ? q.assets : assets.filter(a => a.status === 'active' && !a.heldForOthers);
  if (!named && q.assetType) held = held.filter(a => a.assetType === q.assetType.id);
  // A bank account the user calls a savings account is savings too
  let savers = named || q.assetType ? [] : accounts.filter(a => !a.heldForOthers && / sav/.test(clean(a.name)));
  if (q.flags.savingsAccounts && savers.length) held = [];
  if (q.accounts.length && !q.assetType) { savers = q.accounts; if (!named) held = []; }
  const sharedName = named && savers.length > 0;

  const what = q.assetType ? `${q.assetType.label} holdings` : held.length ? 'savings and investments' : 'savings accounts';
  if (!held.length && !savers.length) {
    return reply(q.assetType ? `You don't have any ${what} recorded.` : "You haven't recorded any savings or investments yet. Add them under Accounts → Savings & Investments.");
  }

  const r = tally([
    ...held.map(a => ({
      label: a.name, amount: a.currentValue || 0, currency: a.currency, base: a.baseValue || 0, cost: a.costBasis || 0, units: Number(a.units) || 0, asset: a,
      sub: [typeLabel(a.assetType), a.units > 0 ? `${a.units} units` : null, a.status !== 'active' ? 'closed' : null].filter(Boolean).join(' · '),
    })),
    ...savers.map(a => ({ label: a.name, amount: a.balance || 0, currency: a.currency, base: a.baseBalance || 0,
      sub: / sav/.test(clean(a.name)) ? 'Savings account' : ACCOUNT_TYPE_LABEL[a.type] || 'Account' })),
  ], q, ctx);
  if (r.total === null) return noRate(r.code);

  const n = r.items.length;
  const total = `**${fmtCur(r.total, r.code)}**`;
  const fmt = (v) => fmtCur(v, r.code);

  if (q.flags.maturity && n) {
    const dated = r.items.filter(i => /^\d{4}-\d{2}-\d{2}$/.test(i.asset?.maturityDate || ''))
      .sort((a, b) => a.asset.maturityDate.localeCompare(b.asset.maturityDate));
    if (!dated.length) {
      return reply(`${n === 1 ? `**${r.items[0].label}** has no` : 'None of these has a'} maturity date recorded. You can add one by editing the investment under Accounts.`,
        { rows: n > 1 ? moneyRows(r, ctx) : [] });
    }
    const wait = (date) => { const d = dayCount(ctx.today, date) - 1; return d > 0 ? `in ${plural(d, 'day')}` : d === 0 ? 'today' : `${plural(-d, 'day')} ago`; };
    const next = dated.find(i => i.asset.maturityDate >= ctx.today) || dated[dated.length - 1];
    const past = next.asset.maturityDate < ctx.today;
    return reply(`**${next.label}** ${past ? 'matured' : 'matures'} on **${fmtDay(next.asset.maturityDate)}** (${wait(next.asset.maturityDate)}), worth ${fmtCur(next.amount, next.currency)} today.`, {
      rows: dated.length > 1 ? dated.map(i => ({ label: i.label, sub: `${fmtCur(i.amount, i.currency)} · ${wait(i.asset.maturityDate)}`, value: fmtDay(i.asset.maturityDate) })) : [],
      notes: dated.length < n ? [`${plural(n - dated.length, 'investment')} ${n - dated.length === 1 ? 'has' : 'have'} no maturity date recorded.`] : [],
      suggestions: ['What are my savings and investments worth?', 'What are my most liquid assets?'],
    });
  }

  if ((q.flags.gain || q.flags.cost) && n) {
    // What was put in, valued the same way as the holding itself
    const stake = r.items.filter(i => i.cost > 0 && i.amount > 0).map(i => {
      const value = r.val(i), paid = i.cost * (value / i.amount);
      return { ...i, value, paid, gain: value - paid };
    }).sort((a, b) => b.gain - a.gain);
    if (!stake.length) return reply("I can't tell how these have done, because none of them has an amount put in recorded.", { rows: moneyRows(r, ctx) });
    const value = sum(stake, i => i.value), paid = sum(stake, i => i.paid), gain = value - paid;
    const pct = (g, base) => (base > 0 ? ` (${Math.abs(Math.round((g / base) * 1000) / 10)}%)` : '');
    const moved = (g) => `${fmt(Math.abs(g))} ${g >= 0 ? 'up' : 'down'}`;
    const subject = stake.length === 1 ? `**${stake[0].label}** is` : `Your ${what} are`;
    let line;
    if ((q.flags.most || q.flags.least) && stake.length > 1) {
      const pick = q.flags.least ? stake[stake.length - 1] : stake[0];
      line = `**${pick.label}** has done ${q.flags.least ? 'worst' : 'best'}: **${moved(pick.gain)}**${pct(pick.gain, pick.paid)}, worth ${fmt(pick.value)} against the ${fmt(pick.paid)} you put in.`;
    } else if (q.flags.cost && !q.flags.gain) {
      line = `You've put **${fmt(paid)}** into ${stake.length === 1 ? `**${stake[0].label}**` : `your ${what}`}, and ${stake.length === 1 ? 'it is' : 'they are'} worth ${fmt(value)} today.`;
    } else {
      line = `${subject} **${moved(gain)}**${pct(gain, paid)}: worth ${fmt(value)} against the ${fmt(paid)} you put in.`;
    }
    const notes = moneyNotes(r, ctx);
    if (r.kind === 'mixed' || r.kind === 'convert') notes.push('Amounts in other currencies are converted at today\'s rate, so currency movements are not counted as gains.');
    if (stake.length < n) notes.push(`${plural(n - stake.length, 'item')} left out because no amount put in is recorded.`);
    return reply(line, {
      rows: stake.length > 1 ? stake.slice(0, 8).map(i => ({ label: i.label, sub: `put in ${fmt(i.paid)} · now ${fmt(i.value)}`,
        value: `${i.gain >= 0 ? '+' : '-'}${fmt(Math.abs(i.gain))}`, tone: i.gain >= 0 ? 'good' : 'bad' })) : [],
      notes, suggestions: ['What are my savings and investments worth?', 'Which investments mature soon?'],
    });
  }

  let text;
  const counted = r.items.filter(i => i.units > 0);
  if (r.kind === 'filter' && !n) text = `You don't have any ${what} in ${r.code}.`;
  else if (q.flags.count && counted.length) {
    text = `You hold ${listOf(counted.map(i => `**${i.units} ${i.units === 1 ? 'unit' : 'units'}** of ${i.label}`))}, worth ${r.kind === 'convert' ? 'about ' : ''}${total}${counted.length > 1 ? ' in all' : ''}.`;
  } else if (sharedName && n > 1) {
    text = `Everything under that name comes to ${r.kind === 'convert' ? 'about ' : ''}${total}${r.kind === 'mixed' ? `, in ${ctx.baseCurrency} at today's rates` : ''}.`;
  } else if ((q.flags.most || q.flags.least) && n > 1) {
    const ranked = [...r.items].sort((a, b) => r.val(b) - r.val(a));
    const pick = q.flags.least ? ranked[ranked.length - 1] : ranked[0];
    text = `**${pick.label}** is your ${q.flags.least ? 'smallest' : 'largest'} holding: **${fmtCur(pick.amount, pick.currency)}**.`;
  } else if ((named || q.accounts.length || !held.length) && n === 1) text = `**${r.items[0].label}** ${held.length ? 'is worth' : 'has'} ${r.kind === 'convert' ? 'about ' : ''}${total}.`;
  else if (r.kind === 'filter') text = `You have ${total} in ${what} held in ${r.code}.`;
  else if (r.kind === 'convert') text = `Converted into ${r.code}, your ${what} come to about ${total}.`;
  else text = `Your ${what} come to ${total}${r.kind === 'mixed' ? `, in ${ctx.baseCurrency} at today's rates` : ''}.`;

  const notes = moneyNotes(r, ctx);
  // What was put in, valued the same way as the holding itself
  const invested = r.items.filter(i => i.cost > 0 && i.amount > 0);
  if (invested.length) {
    const value = sum(invested, r.val), cost = sum(invested, i => i.cost * (r.val(i) / i.amount));
    const gain = value - cost;
    if (Math.abs(gain) >= 0.005) {
      notes.push(`${invested.length === n ? 'That is' : 'The investments are worth'} ${fmtCur(Math.abs(gain), r.code)} ${gain > 0 ? 'more' : 'less'} than the ${fmtCur(cost, r.code)} you put in.`);
    }
  }
  if (r.kind === 'filter' && q.curMode === 'auto' && !r.also && r.others > 0 && r.allConverted !== null) {
    notes.push(`All your ${what} converted into ${r.code} would be about ${fmtCur(r.allConverted, r.code)}.`);
  }
  r.items.flatMap(i => i.asset || []).filter(a => /^\d{4}-\d{2}-\d{2}$/.test(a.maturityDate || '') && a.maturityDate >= ctx.today && a.maturityDate <= shift(ctx.today, 60))
    .slice(0, 2).forEach(a => notes.push(`Maturity date for ${a.name}: ${fmtDay(a.maturityDate)}.`));

  return reply(alsoIn(text, r, ctx), {
    rows: n > 1 || (!named && held.length && n === 1) ? moneyRows(r, ctx) : [], notes,
    suggestions: [r.kind === 'filter' ? `How much cash is in my ${curNoun(r.code)} accounts?` : 'What is my total cash balance?',
      'How much did I save this month?', "What's my net worth?"],
  });
}

function answerDebts(q, ctx) {
  const { debts, transactions, fmtCur } = ctx;
  const named = q.debts.length > 0;
  const open = (d) => d.status !== 'paid' && (Number(d.currentBalance) || 0) > 0.005;
  const paid = debts.filter(d => !open(d));
  const pool = named ? q.debts : debts.filter(open);
  if (!pool.length) {
    return reply(debts.length ? `You have no debts outstanding. ${plural(paid.length, 'debt')} ${paid.length === 1 ? 'is' : 'are'} paid off.` : "You haven't recorded any debts or loans.");
  }
  const repaidOn = (d) => sum(transactions.filter(t => t.debtId === d.id && t.type !== 'transfer'), t => t.debtAmount ?? t.amount);
  if (named && pool.length === 1 && !open(pool[0])) {
    const d = pool[0], repaid = repaidOn(d);
    return reply(`**${d.name}** is paid off${d.paidOffDate ? ` (${fmtDay(d.paidOffDate)})` : ''}. Nothing is owed on it.`,
      { notes: repaid > 0 ? [`You repaid ${fmtCur(repaid, d.currency)} in all.`] : [], suggestions: ['How much do I owe?'] });
  }
  const r = tally(pool.map(d => ({
    label: d.name, amount: Number(d.currentBalance) || 0, currency: d.currency, base: d.baseBalance || 0, debt: d,
    sub: [open(d) ? null : 'paid off', d.originalAmount > 0 ? `of ${fmtCur(d.originalAmount, d.currency)} borrowed` : null,
      Number(d.interestRate) > 0 ? `${d.interestRate}% interest` : null,
      open(d) && d.monthlyPayment > 0 ? `${fmtCur(d.monthlyPayment, d.currency)} a month` : null].filter(Boolean).join(' · '),
  })), q, ctx);
  if (r.total === null) return noRate(r.code);

  const n = r.items.length;
  const total = `**${fmtCur(r.total, r.code)}**`;
  let text;
  if (r.kind === 'filter' && !n) text = `You don't owe anything in ${r.code}.`;
  else if (named && n === 1) text = `You owe ${r.kind === 'convert' ? 'about ' : ''}${total} on **${r.items[0].label}**.`;
  else if (r.kind === 'convert') text = `Converted into ${r.code}, you owe about ${total} across ${plural(n, 'debt')}.`;
  else text = `You owe ${total} ${n === 1 ? 'on 1 debt' : `across ${n} debts`}${r.kind === 'filter' ? ` in ${r.code}` : r.kind === 'mixed' ? `, in ${ctx.baseCurrency} at today's rates` : ''}.`;

  const notes = moneyNotes(r, ctx);
  if (n === 1) {
    const d = r.items[0].debt, repaid = repaidOn(d);
    if (repaid > 0) notes.push(`You've repaid ${fmtCur(repaid, d.currency)} on it so far.`);
  }
  if (!named && paid.length) notes.push(`${plural(paid.length, 'debt')} already paid off.`);
  return reply(alsoIn(text, r, ctx), { rows: n > 1 || (n === 1 && r.items[0].sub) ? moneyRows(r, ctx) : [], notes,
    suggestions: ['Who owes me money?', "What's my net worth?"] });
}

function answerLends(q, ctx) {
  const { lends, fmtCur, convert, baseCurrency, today } = ctx;
  const named = q.lends.length > 0;
  const owing = (l) => isLendOpen(l) && lendOutstanding(l) > 0.005;
  const pool = named ? q.lends : lends.filter(owing);
  if (!pool.length) return reply(lends.length ? 'Nobody owes you money right now. Everything you lent has been settled.' : "You haven't recorded any money lent to others.");

  const r = tally(pool.map(l => {
    const left = owing(l) ? lendOutstanding(l) : 0;
    const overdue = isLendOverdue(l, today);
    return {
      label: l.name, amount: left, currency: l.currency, base: convert(left, l.currency, baseCurrency) ?? 0, lend: l, overdue,
      sub: [!owing(l) ? (l.status === 'written_off' ? 'written off' : 'settled') : null,
        overdue ? `overdue since ${fmtDay(l.dueDate)}` : owing(l) && l.dueDate ? `due ${fmtDay(l.dueDate)}` : null].filter(Boolean).join(' · '),
      tone: overdue ? 'bad' : undefined,
    };
  }), q, ctx);
  if (r.total === null) return noRate(r.code);

  const n = r.items.length;
  const total = `**${fmtCur(r.total, r.code)}**`;
  let text;
  if (r.kind === 'filter' && !n) text = `Nobody owes you anything in ${r.code}.`;
  else if (named && n === 1) {
    text = r.total > 0.005 ? `**${r.items[0].label}** owes you ${r.kind === 'convert' ? 'about ' : ''}${total}.`
      : `**${r.items[0].label}** doesn't owe you anything now.`;
  } else text = `You're owed ${r.kind === 'convert' ? 'about ' : ''}${total} by ${plural(n, 'person').replace('persons', 'people')}${r.kind === 'mixed' ? `, in ${baseCurrency} at today's rates` : ''}.`;

  const notes = moneyNotes(r, ctx);
  const late = r.items.filter(i => i.overdue).length;
  if (late && n > 1) notes.push(`${plural(late, 'loan')} ${late === 1 ? 'is' : 'are'} overdue.`);
  return reply(alsoIn(text, r, ctx), { rows: n > 1 || (n === 1 && r.items[0].sub) ? moneyRows(r, ctx) : [], notes,
    suggestions: ['How much do I owe?', "What's my net worth?"] });
}

function answerNetWorth(q, ctx) {
  const { accounts, assets, fmtCur, convert, baseCurrency, missingRates = [] } = ctx;
  const p = netPosition(ctx);
  const code = q.currency || baseCurrency;
  const to = (v) => convert(v, baseCurrency, code);
  if (to(p.netWorth) === null) return noRate(code);
  const rows = [
    { label: 'Cash accounts', value: fmtCur(to(p.cash), code) },
    { label: 'Savings & investments', value: fmtCur(to(p.investments), code) },
    p.lent > 0 ? { label: 'Money lent', value: fmtCur(to(p.lent), code) } : null,
    p.debts > 0 ? { label: 'Debts', value: `-${fmtCur(to(p.debts), code)}`, tone: 'bad' } : null,
  ].filter(Boolean);
  const notes = [];
  const heldTotal = sum(accounts.filter(a => a.heldForOthers), a => a.baseBalance)
    + sum(assets.filter(a => a.status === 'active' && a.heldForOthers), a => a.baseValue);
  if (heldTotal > 0) notes.push(`Not counted: ${fmtCur(to(heldTotal), code)} held for others.`);
  if (missingRates.length) notes.push(`No exchange rate for ${listOf(missingRates)}, so those amounts are left out.`);
  const text = code === baseCurrency
    ? `Your net worth is **${fmtCur(p.netWorth, code)}**.`
    : `Your net worth is about **${fmtCur(to(p.netWorth), code)}** (${fmtCur(p.netWorth, baseCurrency)}) at today's rate.`;
  return reply(text, { rows, notes, suggestions: ['What is my total cash balance?', 'How much do I owe?', 'What are my savings worth?'] });
}

function answerHeld(q, ctx) {
  const { accounts, assets, fmtCur } = ctx;
  const items = [
    ...accounts.filter(a => a.heldForOthers).map(a => ({ label: a.name, sub: ACCOUNT_TYPE_LABEL[a.type] || 'Account', amount: a.balance || 0, currency: a.currency, base: a.baseBalance || 0 })),
    ...assets.filter(a => a.status === 'active' && a.heldForOthers).map(a => ({ label: a.name, sub: 'Investment', amount: a.currentValue || 0, currency: a.currency, base: a.baseValue || 0 })),
  ];
  if (!items.length) return reply("You aren't holding any money for others. You can mark an account that way when you edit it.");
  const r = tally(items, q, ctx);
  if (r.total === null) return noRate(r.code);
  return reply(`You're holding ${r.kind === 'convert' ? 'about ' : ''}**${fmtCur(r.total, r.code)}** for others. It isn't counted in your cash or net worth.`,
    { rows: moneyRows(r, ctx), notes: moneyNotes(r, ctx), suggestions: ['What is my total cash balance?'] });
}

// How quickly money can be turned into spending money, going by the kind of account or investment
const LIQUIDITY = [
  { key: 'now',    label: 'Available now',           what: 'cash, mobile money and bank accounts' },
  { key: 'days',   label: 'Can be sold within days', what: 'shares, mutual funds and crypto' },
  { key: 'locked', label: 'Tied up until maturity',  what: 'fixed deposits, treasury bills and susu' },
  { key: 'slow',   label: 'Slow to sell',            what: 'property and other investments' },
];
const ASSET_TIER = { stocks: 'days', mutualfund: 'days', crypto: 'days', fixed: 'locked', tbill: 'locked', susu: 'locked', property: 'slow' };

function answerLiquid(q, ctx) {
  const { accounts, assets, fmtCur, convert, baseCurrency, missingRates = [] } = ctx;
  const code = q.currency || baseCurrency;
  if (convert(1, baseCurrency, code) === null) return noRate(code);
  const show = (v) => fmtCur(convert(v, baseCurrency, code), code);
  const held = assets.filter(a => a.status === 'active' && !a.heldForOthers);
  const items = [
    ...accounts.filter(a => !a.heldForOthers).map(a => ({ tier: 'now', base: a.baseBalance || 0 })),
    ...held.map(a => ({ tier: ASSET_TIER[a.assetType] || 'slow', base: a.baseValue || 0 })),
  ];
  if (!items.length) return reply("You haven't added any accounts or investments yet, so there is nothing to rank.");
  const tiers = LIQUIDITY.map(t => {
    const mine = items.filter(i => i.tier === t.key);
    return { ...t, count: mine.length, total: sum(mine, i => i.base) };
  });
  const [now, days, locked, slow] = tiers;
  const about = code === baseCurrency ? '' : 'about ';

  let text;
  if (/ (illiquid|least liquid|tied up|locked (up|in|away)) /.test(q.text)) {
    const parts = [locked, slow].filter(t => t.count).map(t => `${show(t.total)} in ${t.what}`);
    text = parts.length
      ? `**${show(locked.total + slow.total)}** of your money is hard to get at quickly: ${listOf(parts)}.`
      : 'None of your money is tied up: everything is in accounts or investments you can get at within days.';
  } else if (/ most liquid | (now|immediately|straight away|today|short notice|instant) /.test(q.text) || !days.count) {
    text = `Your most liquid money is ${about}**${show(now.total)}**, held in ${now.what} and available straight away.`;
  } else {
    text = `Your liquid assets come to ${about}**${show(now.total + days.total)}**: ${show(now.total)} available straight away, and ${show(days.total)} in ${days.what} that can usually be sold within days.`;
  }

  const notes = [];
  if (days.count) notes.push('Shares and funds can usually be sold within days, but what you get depends on the price that day.');
  if (locked.count) notes.push('Fixed deposits and treasury bills are normally locked until they mature, and ending one early can cost you interest.');
  held.filter(a => ASSET_TIER[a.assetType] === 'locked' && /^\d{4}-\d{2}-\d{2}$/.test(a.maturityDate || '')
    && a.maturityDate >= ctx.today && a.maturityDate <= shift(ctx.today, 60))
    .slice(0, 3).forEach(a => notes.push(`${a.name} matures on ${fmtDay(a.maturityDate)}.`));
  notes.push('This goes by the type each investment has in the app, so an instant-access saver recorded as a fixed deposit counts as tied up.');
  if (missingRates.length) notes.push(`No exchange rate for ${listOf(missingRates)}, so those amounts are left out.`);

  return reply(text, {
    rows: tiers.filter(t => t.count).map(t => ({ label: t.label, sub: `${plural(t.count, 'item')} · ${t.what}`, value: show(t.total) })),
    notes, suggestions: ['What is my total cash balance?', 'What are my shares worth?', 'What are my fixed deposits worth?'],
  });
}

const FLOW_WORDS = {
  expense: { did: 'You spent', usually: 'You spend', none: 'spending', each: 'on', acct: 'from' },
  income:  { did: 'You received', usually: 'You receive', none: 'income', each: 'from', acct: 'into' },
  savings: { did: 'You put', usually: 'You put', none: 'savings', each: 'into', acct: 'from' },
};

function answerFlow(q, ctx, type) {
  const { transactions, accounts, fmtCur } = ctx;
  const w = FLOW_WORDS[type];
  const per = q.flags.per;
  const period = q.period || (per ? lastFullMonths(ctx.today) : thisMonth(ctx.today));
  const inPeriod = transactions.filter(t => t.type === type && t.date >= period.start && t.date <= period.end);

  // A named category or payee counts wherever it was recorded; a plain total is personal only,
  // as on the Dashboard
  let txs = inPeriod, about = '', category = q.category;
  const matching = (term) => inPeriod.filter(t => clean(t.description).includes(term));
  if (q.term && matching(q.term).length) { txs = matching(q.term); about = ` ${type === 'income' ? 'from' : 'on'} "${q.term}"`; category = null; }
  else if (category) { txs = inPeriod.filter(t => t.category === category.name); about = ` ${w.each} ${category.name}`; }
  else if (q.term) { txs = []; about = ` matching "${q.term}"`; }
  else txs = inPeriod.filter(isPersonal);
  const projectTotal = category || q.term ? 0 : sum(inPeriod.filter(t => !isPersonal(t)), t => t.baseAmount);

  if (q.accounts.length || q.accountType) {
    const from = q.accounts.length ? q.accounts : accounts.filter(a => a.type === q.accountType);
    const ids = new Set(from.map(a => a.id));
    txs = txs.filter(t => ids.has(t.accountId));
    about += ` ${w.acct} ${q.accounts.length ? listOf(from.map(a => a.name)) : `your ${ACCOUNT_TYPE_NOUN[q.accountType]} accounts`}`;
  }

  const r = tally(txs.map(t => ({ amount: t.amount || 0, currency: t.currency, base: t.baseAmount || 0, t })), q, ctx);
  if (r.total === null) return noRate(r.code);
  const n = r.items.length;
  const inCur = r.kind === 'filter' ? ` in ${r.code}` : '';
  if (!n) {
    return reply(`I couldn't find any ${w.none}${about}${inCur} ${period.label}.`,
      { suggestions: [`How much did I ${type === 'income' ? 'earn' : type === 'savings' ? 'save' : 'spend'} this year?`, 'Show my recent transactions'] });
  }

  const total = `**${fmtCur(r.total, r.code)}**`;
  let text = type === 'savings'
    ? `${w.did} ${r.kind === 'convert' ? 'about ' : ''}${total}${about || ' into savings and investments'}${inCur} ${period.label}.`
    : `${w.did} ${r.kind === 'convert' ? 'about ' : ''}${total}${about}${inCur} ${period.label}.`;
  // "a month", "on average": the total spread over the days the period covers so far
  let spread = null;
  if (per) {
    const dates = r.items.map(i => i.t.date).sort();
    const from = period.all ? dates[0] : period.start;
    const to = period.end > ctx.today ? ctx.today : period.end;
    const days = Math.max(1, dayCount(from, to));
    const wholeMonths = per === 'month' && !period.all && /-01$/.test(from) && to === period.end
      && dateOf(shift(to, 1)).getDate() === 1;
    const months = (dateOf(to).getFullYear() - dateOf(from).getFullYear()) * 12 + dateOf(to).getMonth() - dateOf(from).getMonth() + 1;
    const each = wholeMonths ? r.total / months : r.total / (days / { month: 30.4375, week: 7, day: 1 }[per]);
    spread = { days };
    text = `${w.usually} about **${fmtCur(each, r.code)} a ${per}**${type === 'savings' && !about ? ' into savings and investments' : about}${inCur}, averaged ${period.all ? 'over all your records' : period.label}.`;
  }

  // One line per transaction when the question is narrow, per category when it's a broad total
  let rows;
  if (category || q.term || n <= 4) {
    const acct = (id) => accounts.find(a => a.id === id)?.name;
    const newest = r.items.map(i => i.t).sort(newestFirst);
    rows = newest.slice(0, 6).map(t => ({
      label: t.description || t.category,
      sub: [shortDay(t.date), category ? acct(t.accountId) : t.category].filter(Boolean).join(' · '),
      value: fmtCur(t.amount, t.currency),
    }));
    if (newest.length > 6) rows.push({ label: `${newest.length - 6} more`, sub: '', value: '' });
  } else {
    const groups = {};
    r.items.forEach(i => {
      const g = (groups[i.t.category || 'Other'] ||= { label: i.t.category || 'Other', value: 0, count: 0 });
      g.value += r.val(i); g.count += 1;
    });
    const sorted = Object.values(groups).sort((a, b) => b.value - a.value);
    const shown = sorted.length > 7 ? sorted.slice(0, 6) : sorted;
    rows = shown.map(g => ({ label: g.label, sub: plural(g.count, 'transaction'), value: fmtCur(g.value, r.code) }));
    if (shown.length < sorted.length) {
      const rest = sorted.slice(6);
      rows.push({ label: `${rest.length} other categories`, sub: '', value: fmtCur(sum(rest, g => g.value), r.code) });
    }
  }

  const notes = moneyNotes(r, ctx);
  if (q.category?.hint && category) notes.push(`I counted everything recorded under ${category.name}.`);
  if (type === 'savings' && !about && r.kind !== 'filter') {
    const income = sum(transactions.filter(t => t.type === 'income' && isPersonal(t) && t.date >= period.start && t.date <= period.end), t => t.baseAmount);
    const saved = sum(r.items, i => i.base);
    if (income > 0) notes.push(`That's ${Math.round((saved / income) * 100)}% of your income ${period.label}.`);
  }
  if (projectTotal > 0) notes.push(`Project ${w.none} of ${fmtCur(projectTotal, ctx.baseCurrency)} is kept separate and isn't included.`);
  if (spread) notes.unshift(`That is ${fmtCur(r.total, r.code)} in all over ${plural(spread.days, 'day')}.`);
  if (!q.period) notes.push(per ? 'With no period given, I used the last three full months.' : 'I assumed you meant this month.');
  const suggestions = type === 'expense'
    ? ['What about last month?', 'What did I spend the most on?', 'How much is left in my budgets?']
    : ['What about last month?', 'And this year?'];
  return reply(alsoIn(text, r, ctx), { rows, notes, suggestions });
}

// Money in against money out over a period
function answerCashflow(q, ctx) {
  const { transactions, fmtCur, baseCurrency } = ctx;
  const fmt = (v) => fmtCur(v, baseCurrency);
  const period = q.period || thisMonth(ctx.today);
  const of = (type) => sum(transactions.filter(t => t.type === type && isPersonal(t) && t.date >= period.start && t.date <= period.end), t => t.baseAmount);
  const income = of('income'), spent = of('expense'), saved = of('savings');
  const when = period.label.charAt(0).toUpperCase() + period.label.slice(1);
  if (!income && !spent) return reply(`I couldn't find any income or spending ${period.label}.`, { suggestions: ['What about last month?', 'And this year?'] });
  const left = income - spent;
  const text = left >= 0
    ? `${when} you received ${fmt(income)} and spent ${fmt(spent)}, so **${fmt(left)}** was left${saved > 0 ? `, and ${fmt(saved)} went into savings and investments` : ''}.`
    : `${when} you spent **${fmt(-left)} more** than you received: ${fmt(income)} came in and ${fmt(spent)} went out.`;
  const notes = [];
  if (income > 0) notes.push(`Spending was ${Math.round((spent / income) * 100)}% of income${saved > 0 ? `, and savings ${Math.round((saved / income) * 100)}%` : ''}.`);
  if (!q.period) notes.push('I assumed you meant this month.');
  return reply(text, {
    rows: [
      { label: 'Income', value: fmt(income), tone: 'good' },
      { label: 'Spending', value: `-${fmt(spent)}` },
      saved > 0 ? { label: 'Saved and invested', value: `-${fmt(saved)}` } : null,
      { label: 'Left after all of that', value: `${left - saved < 0 ? '-' : ''}${fmt(Math.abs(left - saved))}`, tone: left - saved < 0 ? 'bad' : undefined },
    ].filter(Boolean),
    notes, suggestions: ['What about last month?', 'What did I spend the most on?'],
  });
}

// Several kinds of money added together: cash and investments by default, or the kinds the
// question lists. Debts, when asked for, come off the total.
const GROUPS = {
  cash:  { label: 'Cash accounts',         phrase: (v) => `${v} in cash accounts` },
  held:  { label: 'Savings & investments', phrase: (v) => `${v} in savings and investments` },
  lent:  { label: 'Money lent',            phrase: (v) => `${v} lent to others` },
  debts: { label: 'Debts',                 phrase: (v) => `${v} of debts` },
};

function answerEverything(q, ctx) {
  const { accounts, assets, debts, lends, fmtCur, convert, baseCurrency } = ctx;
  const groups = q.groups?.length ? q.groups : ['cash', 'held'];
  const openDebts = debts.filter(d => d.status !== 'paid' && (Number(d.currentBalance) || 0) > 0.005);
  const all = {
    cash: accounts.filter(a => !a.heldForOthers).map(a => ({ amount: a.balance || 0, currency: a.currency, base: a.baseBalance || 0 })),
    held: assets.filter(a => a.status === 'active' && !a.heldForOthers).map(a => ({ amount: a.currentValue || 0, currency: a.currency, base: a.baseValue || 0 })),
    // Unpaid principal, as net worth counts it: interest is income when it arrives
    lent: lends.filter(isLendOpen).map(l => ({ amount: lendPrincipalLeft(l), currency: l.currency, base: l.baseOwed ?? convert(lendPrincipalLeft(l), l.currency, baseCurrency) ?? 0 })),
    debts: openDebts.map(d => ({ amount: -(Number(d.currentBalance) || 0), currency: d.currency, base: -(d.baseBalance || 0) })),
  };
  const items = groups.flatMap(g => all[g].map(i => ({ ...i, group: g })));
  if (!items.length) return reply("You haven't recorded anything under those yet.");

  // "...in cedis" on a combined total means shown in cedis, unless the wording says "cedi accounts"
  const r = tally(items, { ...q, curMode: q.curMode === 'auto' ? 'convert' : q.curMode }, ctx);
  if (r.total === null) return noRate(r.code);
  if (!r.items.length) return reply(`You don't hold anything in ${r.code}.`);

  const of = (g) => sum(r.items.filter(i => i.group === g), r.val);
  const show = (v) => fmtCur(Math.abs(v), r.code);
  const present = groups.filter(g => r.items.some(i => i.group === g));
  const adds = present.filter(g => g !== 'debts').map(g => GROUPS[g].phrase(show(of(g))));
  const split = `${listOf(adds)}${present.includes('debts') ? `, less ${GROUPS.debts.phrase(show(of('debts')))}` : ''}`;
  const total = `**${fmtCur(r.total, r.code)}**`;
  const text = r.kind === 'filter' ? `Held in ${r.code}, that comes to ${total}: ${split}.`
    : r.kind === 'convert' && r.code !== baseCurrency ? `In ${r.code}, that comes to about ${total} at today's rates: ${split}.`
    : `Together that comes to ${total}${r.kind === 'single' ? '' : `, in ${r.code} at today's rates`}: ${split}.`;

  const notes = moneyNotes(r, ctx);
  if (r.kind === 'convert') {
    const native = r.items.filter(i => i.currency === r.code);
    if (native.length && native.length < r.items.length) {
      notes.push(`Of this, ${fmtCur(sum(native, i => i.amount), r.code)} is actually held in ${r.code}; the rest is converted.`);
    }
  }
  const missing = groups.filter(g => !present.includes(g));
  if (missing.length) notes.push(`Nothing is recorded under ${listOf(missing.map(g => GROUPS[g].label.toLowerCase()))}${r.kind === 'filter' ? ` in ${r.code}` : ''}.`);
  if (!groups.includes('debts') && openDebts.length) notes.push("Debts aren't taken off here. Ask for your net worth to see what's left after them.");
  return reply(alsoIn(text, r, ctx), {
    rows: present.map(g => ({ label: GROUPS[g].label, sub: plural(r.items.filter(i => i.group === g).length, 'item'),
      value: `${g === 'debts' ? '-' : ''}${show(of(g))}`, tone: g === 'debts' ? 'bad' : undefined })),
    notes, suggestions: ["What's my net worth?", 'What are my most liquid assets?', 'What is my total cash balance?'],
  });
}

function answerTop(q, ctx) {
  const { transactions, fmtCur, baseCurrency } = ctx;
  const period = q.period || thisMonth(ctx.today);
  const spent = transactions.filter(t => t.type === 'expense' && isPersonal(t) && t.date >= period.start && t.date <= period.end);
  if (!spent.length) return reply(`I couldn't find any spending ${period.label}.`, { suggestions: ['What about last month?'] });
  const total = sum(spent, t => t.baseAmount);
  const notes = q.period ? [] : ['I assumed you meant this month.'];

  if (q.flags.byCategory || / (on|go|gone|going|went) $/.test(q.text) || !/ (expenses?|purchases?|payments?|costs?) /.test(q.text)) {
    const groups = {};
    spent.forEach(t => { (groups[t.category || 'Other'] ||= { label: t.category || 'Other', value: 0, count: 0 }).value += t.baseAmount || 0; groups[t.category || 'Other'].count += 1; });
    const sorted = Object.values(groups).sort((a, b) => b.value - a.value);
    const top = sorted[0];
    return reply(`Most of your spending ${period.label} went on **${top.label}**: **${fmtCur(top.value, baseCurrency)}**, ${Math.round((top.value / total) * 100)}% of the ${fmtCur(total, baseCurrency)} total.`, {
      rows: sorted.slice(0, 6).map(g => ({ label: g.label, sub: `${Math.round((g.value / total) * 100)}% · ${plural(g.count, 'transaction')}`, value: fmtCur(g.value, baseCurrency) })),
      notes, suggestions: ['What was my biggest expense?', 'How much is left in my budgets?'],
    });
  }
  const largest = [...spent].sort((a, b) => (b.baseAmount || 0) - (a.baseAmount || 0)).slice(0, 5);
  const big = largest[0];
  return reply(`Your largest expense ${period.label} was **"${big.description || big.category}"** at **${fmtCur(big.amount, big.currency)}** on ${fmtDay(big.date)}.`, {
    rows: largest.map(t => ({ label: t.description || t.category, sub: `${shortDay(t.date)} · ${t.category}`, value: fmtCur(t.amount, t.currency) })),
    notes, suggestions: ['What did I spend the most on?', 'How much did I spend this month?'],
  });
}

function answerBudget(q, ctx) {
  const { budgets, transactions, fmtCur, baseCurrency } = ctx;
  const fmt = (v) => fmtCur(v, baseCurrency);
  const period = q.period?.month ? q.period : thisMonth(ctx.today);
  const when = period.label;
  let list = budgets.filter(b => b.month === period.month);
  if (!list.length) return reply(`You haven't set any budgets for ${period.name}. You can add them on the Budget page.`);
  if (q.category) {
    const one = list.filter(b => b.category === q.category.name);
    if (!one.length) return reply(`You don't have a ${q.category.name} budget for ${period.name}.`, { suggestions: ['How much is left in my budgets?'] });
    list = one;
  }
  const used = (b) => sum(transactions.filter(t => isPersonal(t) && t.type === (b.type || 'expense')
    && t.category === b.category && t.date.startsWith(period.month)), t => t.baseAmount);
  const rowsOf = (type) => list.filter(b => (b.type || 'expense') === type)
    .map(b => ({ ...b, spent: used(b), left: (b.amount || 0) - used(b) }));
  const spending = rowsOf('expense').sort((a, b) => a.left - b.left);
  const targets = [...rowsOf('savings'), ...rowsOf('income')];

  const spendRow = (b) => ({
    label: b.category, sub: `${fmt(b.spent)} of ${fmt(b.amount)} spent`,
    value: b.left >= -0.005 ? `${fmt(Math.max(b.left, 0))} left` : `${fmt(-b.left)} over`, tone: b.left < -0.005 ? 'bad' : undefined,
  });
  const targetRow = (b) => ({
    label: b.category, sub: `${fmt(b.spent)} of ${fmt(b.amount)} ${b.type === 'savings' ? 'saved' : 'received'}`,
    value: b.left > 0.005 ? `${fmt(b.left)} to go` : 'reached', tone: b.left > 0.005 ? undefined : 'good',
  });

  if (q.category && list.length === 1) {
    const b = [...spending, ...targets][0];
    if (b.type === 'savings' || b.type === 'income') {
      const done = b.type === 'savings' ? 'saved' : 'received';
      return reply(b.left > 0.005
        ? `You've ${done} ${fmt(b.spent)} of your ${fmt(b.amount)} ${b.category} ${b.type === 'savings' ? 'target' : 'plan'} ${when}, so **${fmt(b.left)}** is still to go.`
        : `You've ${done} **${fmt(b.spent)}** ${when}, which meets your ${fmt(b.amount)} ${b.category} ${b.type === 'savings' ? 'target' : 'plan'}.`);
    }
    return reply(b.left >= -0.005
      ? `You've spent ${fmt(b.spent)} of your ${fmt(b.amount)} ${b.category} budget ${when}, so **${fmt(Math.max(b.left, 0))}** is left.`
      : `You've spent ${fmt(b.spent)} against a ${fmt(b.amount)} ${b.category} budget ${when}: **${fmt(-b.left)} over**.`,
    { suggestions: ['How much is left in my budgets?', `How much did I spend on ${b.category} last month?`] });
  }

  const rows = [...spending.map(spendRow), ...targets.map(targetRow)];
  if (!spending.length) return reply(`Here is how your targets stand ${when}.`, { rows });
  const budgeted = sum(spending, b => b.amount), spent = sum(spending, b => b.spent);
  const over = spending.filter(b => b.left < -0.005);
  const text = spent <= budgeted
    ? `You've spent ${fmt(spent)} of the ${fmt(budgeted)} you budgeted ${when}, so **${fmt(budgeted - spent)}** is left.`
    : `You've spent ${fmt(spent)} against ${fmt(budgeted)} budgeted ${when}: **${fmt(spent - budgeted)} over**.`;
  const notes = [];
  if (over.length) notes.push(`${listOf(over.map(b => b.category))} ${over.length === 1 ? 'is' : 'are'} over budget.`);
  return reply(text, { rows, notes, suggestions: ['What did I spend the most on?', 'How much did I spend this month?'] });
}

const SIGN = { income: '+', loan: '+', lendrepay: '+', assetout: '+', savings: '→ ', transfer: '⇄ ' };

function answerRecent(q, ctx) {
  const { transactions, fmtCur } = ctx;
  let txs = [...transactions];
  let where = '';
  if (q.period) { txs = txs.filter(t => t.date >= q.period.start && t.date <= q.period.end); where = ` ${q.period.label}`; }
  if (q.accounts.length) {
    const ids = new Set(q.accounts.map(a => a.id));
    txs = txs.filter(t => ids.has(t.accountId) || ids.has(t.toAccountId));
    where = ` on ${listOf(q.accounts.map(a => a.name))}${where}`;
  }
  if (!txs.length) return reply(`I couldn't find any transactions${where}.`);
  txs.sort(newestFirst);
  const rows = txs.slice(0, 6).map(t => ({
    label: t.description || t.category, sub: `${shortDay(t.date)} · ${t.type === 'transfer' ? 'Transfer' : t.category}`,
    value: `${SIGN[t.type] ?? '-'}${fmtCur(t.amount, t.currency)}`,
  }));
  const last = txs[0];
  const text = q.flags.count
    ? `You recorded **${plural(txs.length, 'transaction')}**${where || ' in total'}.`
    : `Your latest transaction${where} was **"${last.description || last.category}"** (${fmtCur(last.amount, last.currency)}) on ${fmtDay(last.date)}.`;
  return reply(text, { rows, notes: txs.length > 6 ? ['Showing the latest 6. The Transactions page has the full list.'] : [],
    suggestions: ['How much did I spend this month?', 'What was my biggest expense?'] });
}

const rateText = (rate) => (rate >= 100 ? rate.toFixed(2) : rate >= 1 ? rate.toFixed(4).replace(/0{1,2}$/, '') : rate.toPrecision(4));

function answerFx(q, ctx) {
  const { convert, fmtCur, baseCurrency, ratesDate } = ctx;
  const dated = ratesDate ? [`Rates from ${ratesDate}. Your own rates in Settings are used where you've set them.`] : [];
  if (q.amount) {
    const from = q.amount.code || (q.currency && q.currency2 ? q.currency : baseCurrency);
    const to = [q.currency, q.currency2, baseCurrency].find(c => c && c !== from);
    if (!to) return reply('Which currency should I convert that into? Try "convert 100 pounds to cedis".');
    const out = convert(q.amount.value, from, to), one = convert(1, from, to);
    if (out === null) return noRate(convert(1, from, baseCurrency) === null ? from : to);
    return reply(`${fmtCur(q.amount.value, from)} is about **${fmtCur(out, to)}**.`, { notes: [`1 ${from} = ${rateText(one)} ${to}.`, ...dated] });
  }
  const from = q.currency, to = q.currency2 || baseCurrency;
  if (from === to) {
    const others = [...currenciesInUse(ctx)].filter(c => c !== baseCurrency && convert(1, baseCurrency, c) !== null);
    if (!others.length) return reply(`${baseCurrency} is your base currency, and you don't hold anything in another one. Ask me about a pair, like "pounds to cedis".`);
    return reply(`Here are today's rates against ${baseCurrency}, your base currency.`, {
      rows: others.map(c => ({ label: `1 ${baseCurrency}`, sub: '', value: `${rateText(convert(1, baseCurrency, c))} ${c}` })), notes: dated });
  }
  const rate = convert(1, from, to);
  if (rate === null) return noRate(convert(1, from, baseCurrency) === null ? from : to);
  return reply(`**1 ${from} = ${rateText(rate)} ${to}** at today's rate.`, { notes: [`1 ${to} = ${rateText(1 / rate)} ${from}.`, ...dated] });
}

function answerProject(q, ctx) {
  const { projects, transactions, fmtCur, baseCurrency, convert } = ctx;
  if (!projects.length) return reply("You haven't set up any projects yet. You can add one under Accounts → Projects.");
  const pool = q.projects.length ? q.projects : projects;
  const stats = pool.map(p => ({ p, s: projectStats(p, transactions, { baseCurrency, convert }) }));
  if (stats.length === 1) {
    const { p, s } = stats[0];
    const fmt = (v) => fmtCur(v, s.currency);
    const notes = [];
    if (s.budgetPct !== null) notes.push(`That's ${Math.round(s.budgetPct)}% of its ${fmt(p.budget)} budget.`);
    if (s.lastDate) notes.push(`Last activity on ${fmtDay(s.lastDate)}.`);
    return reply(`**${p.name}**: you've put in ${fmt(s.putIn)} and it has earned ${fmt(s.earned)}, so it is **${fmt(Math.abs(s.net))} ${s.net >= 0 ? 'ahead' : 'down'}** so far.`, {
      rows: s.categories.slice(0, 6).map(([name, value]) => ({ label: name, sub: 'Spent', value: fmt(value) })), notes });
  }
  const net = sum(stats, x => x.s.netBase);
  return reply(`Across ${plural(stats.length, 'project')} you've put in ${fmtCur(sum(stats, x => x.s.putInBase), baseCurrency)} and earned ${fmtCur(sum(stats, x => x.s.earnedBase), baseCurrency)}: **${fmtCur(Math.abs(net), baseCurrency)} ${net >= 0 ? 'ahead' : 'down'}** overall.`, {
    rows: stats.map(({ p, s }) => ({ label: p.name, sub: `Put in ${fmtCur(s.putIn, s.currency)} · earned ${fmtCur(s.earned, s.currency)}`,
      value: `${s.net < 0 ? '-' : ''}${fmtCur(Math.abs(s.net), s.currency)}`, tone: s.net < 0 ? 'bad' : 'good' })) });
}

// ── Suggested questions ──────────────────────────────────────────────────

export function starterQuestions(ctx) {
  const month = ctx.today.slice(0, 7);
  const own = ctx.accounts.filter(a => !a.heldForOthers);
  const codes = [...new Set(own.map(a => a.currency))];
  const list = ['What is my total cash balance?'];
  if (codes.length > 1) codes.slice(0, 2).forEach(c => list.push(`What is my cash balance in ${curNoun(c)} accounts?`));
  if (ctx.assets.some(a => a.status === 'active')) list.push('What are my savings and investments worth?');
  list.push('How much did I spend this month?');
  if (ctx.budgets.some(b => b.month === month)) list.push('How much is left in my budgets?');
  if (ctx.debts.some(d => d.status !== 'paid')) list.push('How much do I owe?');
  if (ctx.lends.some(isLendOpen)) list.push('Who owes me money?');
  list.push("What's my net worth?");
  return list.slice(0, 6);
}

const answerHelp = (q, ctx) => reply(
  'I can look things up in your records: balances by account or currency, savings and investments, debts, money you have lent, spending, income, budgets and exchange rates. Try one of these, or ask in your own words.',
  { suggestions: starterQuestions(ctx) });

const answerUnknown = (q, ctx) => reply(
  "I couldn't work that one out. I can answer questions about your balances, savings and investments, debts, money lent, spending, income, budgets and exchange rates. Try one of these.",
  { suggestions: starterQuestions(ctx) });

const ANSWERS = {
  help: answerHelp, cash: answerCash, savings: answerSavings, debts: answerDebts, lends: answerLends,
  networth: answerNetWorth, held: answerHeld, budget: answerBudget, top: answerTop, recent: answerRecent,
  fx: answerFx, project: answerProject, liquid: answerLiquid, cashflow: answerCashflow, everything: answerEverything,
  spend:  (q, ctx) => answerFlow(q, ctx, 'expense'),
  income: (q, ctx) => answerFlow(q, ctx, 'income'),
  saved:  (q, ctx) => answerFlow(q, ctx, 'savings'),
};

// Answers one question. `previous` is the `query` returned for the last one, so a short follow-up
// can build on it. Returns { text, rows, notes, suggestions, query }; **bold** marks the figure.
// ctx = { accounts, assets, debts, lends, transactions, budgets, projects, missingRates, baseCurrency,
//         convert, fmtCur, currencies, categories, assetTypes, ratesDate, today }
export function answerQuestion(question, ctx, previous = null) {
  const parsed = parseQuestion(question, ctx);
  const query = parsed.intent ? parsed : (previous && followUp(previous, parsed, ctx)) || parsed;
  const out = (ANSWERS[query.intent] || answerUnknown)(query, ctx);
  if (query === parsed && parsed.unused.length) {
    out.notes = [`I didn't understand ${listOf(parsed.unused.slice(0, 3).map(w => `"${w}"`))}, so this answer doesn't take it into account.`, ...out.notes];
  }
  return { ...out, query: query.intent && query.intent !== 'help' ? query : previous };
}
