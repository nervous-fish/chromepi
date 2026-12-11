// node dev/steps.mjs <file.js exporting default steps array>  — easier than shell-quoted JSON
const steps = (await import(new URL(process.argv[2], `file:///${process.cwd().replace(/\\/g, "/")}/`))).default;
process.argv[2] = JSON.stringify(steps);
await import("./call.mjs");
