// Leaves a promise nothing handles when the module of the page that imports it loads. Its error has no stack, as Bun's timeouts.
void Promise.reject(
  Object.assign(new Error("rejected while loading"), { stack: "" }),
);
