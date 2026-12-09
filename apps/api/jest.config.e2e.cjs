/** Platform-side end-to-end run for the CRM integration. Needs a throwaway local database: see crm-integration.e2e.ts. */
/** @type {import("jest").Config} */
const config = {
  preset: "ts-jest",
  testEnvironment: "node",
  rootDir: ".",
  testRegex: ".*\\.e2e\\.ts$",
  moduleFileExtensions: ["js", "json", "ts"],
  testTimeout: 90000,
};

module.exports = config;
