// Receipt capture: gets a photo or PDF ready and has it read by the readReceipt Cloud Function
// (functions/receipts.js), which returns the transactions on it. The file is read once and not
// kept; nothing is logged until the user has checked the result.

import { app } from './firebase';
import { DEMO } from './demo';

export const MAX_RECEIPT_FILES = 4;
const MAX_EDGE      = 2000;               // px on the long side: enough to read small print
const MAX_PDF_BYTES = 4 * 1024 * 1024;

const problem = (reason) => Object.assign(new Error(reason), { reason });

const toBase64 = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload  = () => resolve(String(reader.result).split(',')[1]);
  reader.onerror = () => reject(problem('bad-files'));
  reader.readAsDataURL(blob);
});

async function decode(file) {
  try { return await createImageBitmap(file); } catch { /* older Safari: fall back to an <img> */ }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw problem('bad-files');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Phone photos are several megabytes; a smaller JPEG reads just as well and uploads in a moment
async function prepare(file) {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF_BYTES) throw problem('too-large');
    return { mediaType: 'application/pdf', data: await toBase64(file) };
  }
  if (!file.type.startsWith('image/')) throw problem('bad-files');
  const image = await decode(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width  = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (!blob) throw problem('bad-files');
  return { mediaType: 'image/jpeg', data: await toBase64(blob) };
}

// Sample result for local demo mode, where there's no Cloud Function to call
const demoResult = (today) => new Promise(resolve => setTimeout(() => resolve({
  readable: true, problem: null,
  transactions: [
    { description: 'Shoprite: groceries', amount: 402, currency: 'GHS', date: today, type: 'expense', category: 'Food & Dining', note: null, splitTotal: 486.5 },
    { description: 'Shoprite: medicines', amount: 84.5, currency: 'GHS', date: today, type: 'expense', category: 'Healthcare', note: null, splitTotal: 486.5 },
    { description: 'ECG prepaid electricity', amount: 200, currency: 'GHS', date: null, type: 'expense', category: 'Utilities', note: 'The total was partly covered by a fold, so check it.' },
    { description: 'Boots pharmacy', amount: 12.49, currency: 'GBP', date: today, type: 'expense', category: 'Healthcare', note: null },
  ],
}), 900));

/**
 * Read receipts. `files` are File objects (photos or PDFs); `context` is
 * { today, baseCurrency, currencies, categories: { expense: [names], income: [names] } }.
 * Resolves to { readable, problem, transactions: [{ description, amount, currency, date, type,
 * category, note, splitTotal }] }; amounts are in the receipt's own currency, and splitTotal is
 * the receipt's full total when one receipt was split across categories. Rejects with an error whose
 * `reason` receiptProblem() turns into a message.
 */
export async function readReceipt(files, context) {
  if (DEMO) return demoResult(context.today);
  if (navigator.onLine === false) throw problem('offline');
  const prepared = [];
  for (const file of files.slice(0, MAX_RECEIPT_FILES)) prepared.push(await prepare(file));
  const { getFunctions, httpsCallable } = await import('firebase/functions');
  const call = httpsCallable(getFunctions(app, 'europe-west2'), 'readReceipt', { timeout: 130000 });
  try {
    return (await call({ files: prepared, ...context })).data;
  } catch (err) {
    const reason = err?.details?.reason
      || { 'functions/not-found': 'not-configured', 'functions/unauthenticated': 'signed-out',
        'functions/unavailable': 'busy', 'functions/deadline-exceeded': 'busy' }[err?.code];
    throw problem(reason || 'no-result');
  }
}

const MESSAGES = {
  offline:          "You're offline. Reading a receipt needs a connection.",
  'daily-limit':    "You've reached today's limit for receipt scans. Add this one by hand, or try again tomorrow.",
  busy:             'The receipt reader is busy right now. Try again in a moment.',
  'not-configured': "Receipt scanning isn't available yet. Add this one by hand for now.",
  'too-large':      'That file is too large. Use a photo, or a PDF under 4 MB.',
  'bad-files':      "That file couldn't be opened. Use a photo (JPG or PNG) or a PDF.",
  'unreadable-file': "That file couldn't be opened. Use a photo (JPG or PNG) or a PDF.",
  'signed-out':     'Please sign in again to scan a receipt.',
};
export const receiptProblem = (err) =>
  MESSAGES[err?.reason] || "The receipt couldn't be read this time. Try again with a clearer photo.";
