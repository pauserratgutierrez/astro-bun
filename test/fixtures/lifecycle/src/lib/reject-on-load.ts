// Leaves a promise nothing handles when the module of the page that imports it loads.
void Promise.reject(new Error("rejected while loading"));
