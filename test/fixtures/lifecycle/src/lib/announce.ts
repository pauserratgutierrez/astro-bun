// Runs once, when the module of the page that imports it loads.
console.log("page module loaded");
if (process.env.SLOW_LOAD)
  await new Promise((resolve) =>
    setTimeout(resolve, Number(process.env.SLOW_LOAD)),
  );
