'use strict';

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'documents', 'borrower');

/** Signed copies the borrower may download. Not the internal servicing file set. */
const DOCUMENTS = Object.freeze({
  'deed-of-trust': {
    title: 'Deed of trust',
    filename: 'deed-of-trust.pdf',
    downloadName: 'Deed-of-Trust-405-Habanero.pdf',
  },
  'promissory-note': {
    title: 'Promissory note',
    filename: 'promissory-note.pdf',
    downloadName: 'Promissory-Note-405-Habanero.pdf',
  },
});

function listBorrowerDocuments() {
  return Object.entries(DOCUMENTS).map(([id, doc]) => ({
    id,
    title: doc.title,
    href: `/documents/${id}`,
  }));
}

function resolveBorrowerDocument(id) {
  const doc = DOCUMENTS[id];
  if (!doc || id.includes('/') || id.includes('..')) return null;
  const filePath = path.join(DIR, doc.filename);
  if (!filePath.startsWith(DIR + path.sep)) return null;
  if (!fs.existsSync(filePath)) return null;
  return {
    title: doc.title,
    downloadName: doc.downloadName,
    filePath,
  };
}

module.exports = {
  listBorrowerDocuments,
  resolveBorrowerDocument,
};
