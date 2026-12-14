if (process.env['CREWAID_EDITION']?.trim() !== 'cloud') {
  throw new Error('Enterprise entrypoints require CREWAID_EDITION=cloud');
}
export {};
