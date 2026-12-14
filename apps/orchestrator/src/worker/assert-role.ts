if (process.env['CREWAID_PROCESS_ROLE']?.trim() !== 'worker') {
  throw new Error('Worker entrypoints require CREWAID_PROCESS_ROLE=worker');
}
export {};
