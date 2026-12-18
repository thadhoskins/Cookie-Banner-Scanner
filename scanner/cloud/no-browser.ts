// Stands in for playwright in the hub's Lambda bundle (scripts/build-lambdas.mjs): the hub never
// opens a browser in cloud mode (scans run on the scanners), so the browser code is not shipped.
const refuse = () => { throw new Error("No browser in the hub: scans run on the scanners (SCANNER_MODE=cloud)"); };
export const chromium = { launch: refuse, launchPersistentContext: refuse, connect: refuse };
export default { chromium };
