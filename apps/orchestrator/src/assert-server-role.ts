if (process.env['CREWAID_PROCESS_ROLE']?.trim() === 'worker') {
  throw new Error('CREWAID_PROCESS_ROLE=worker requires a worker entrypoint');
}
export {};
