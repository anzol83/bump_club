// Test fixture (preloaded with --require): an error no guard catches, thrown from a timer.
setTimeout(() => {
  throw new Error('injected uncaught error (test fixture)');
}, Number(process.env.THROW_AFTER_MS || 1500));
